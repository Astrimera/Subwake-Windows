use std::cell::Cell;
use std::ffi::c_void;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;

const MIB: usize = 1024 * 1024;

pub(crate) const MIN_CELL_HEAP_BYTES: usize = 8 * MIB;
pub(crate) const DEFAULT_CELL_HEAP_BYTES: usize = 64 * MIB;
pub(crate) const MAX_CELL_HEAP_BYTES: usize = 128 * MIB;

// Admission covers active and yielded isolates. Release only after the V8
// thread exits, even when its caller disconnects or initialization unwinds.
const HOST_HEAP_BYTES: usize = 3072 * MIB;
static RESERVED: AtomicUsize = AtomicUsize::new(0);

pub(super) struct Reservation<'a> {
    used: &'a AtomicUsize,
    limit: usize,
    bytes: Cell<usize>,
}

impl<'a> Reservation<'a> {
    fn reserve(used: &'a AtomicUsize, limit: usize, bytes: usize) -> Result<Self, String> {
        let reservation = Self {
            used,
            limit,
            bytes: Cell::new(0),
        };
        if !reservation.grow(bytes) {
            return Err(
                "code mode host heap budget is in use; retry after another cell finishes"
                    .to_owned(),
            );
        }
        Ok(reservation)
    }

    fn grow(&self, bytes: usize) -> bool {
        if self
            .used
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                current
                    .checked_add(bytes)
                    .filter(|next| *next <= self.limit)
            })
            .is_err()
        {
            return false;
        }
        self.bytes.set(self.bytes.get() + bytes);
        true
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        self.used.fetch_sub(self.bytes.get(), Ordering::AcqRel);
    }
}

pub(super) fn reserve(bytes: usize) -> Result<Reservation<'static>, String> {
    Reservation::reserve(&RESERVED, HOST_HEAP_BYTES, bytes.min(MIN_CELL_HEAP_BYTES))
}

/// V8 must be able to unwind after a near-limit notification. Reserve the space
/// in advance so repeated notifications cannot keep raising a cell's limit.
fn termination_reserve(bytes: usize) -> usize {
    (bytes / 4).min(8 * MIB)
}

struct HeapState {
    handle: v8::IsolateHandle,
    exceeded: AtomicBool,
    reserve: usize,
    max: usize,
    reservation: Reservation<'static>,
}

pub(super) struct CellIsolate {
    pub(super) isolate: v8::OwnedIsolate,
}

impl CellIsolate {
    pub(super) fn new(bytes: usize, reservation: Reservation<'static>) -> Self {
        let initial = reservation.bytes.get();
        let reserve = termination_reserve(initial);
        let params = v8::CreateParams::default().heap_limits(0, initial - reserve);
        let mut isolate = v8::Isolate::new(params);
        let state = Box::new(HeapState {
            handle: isolate.thread_safe_handle(),
            exceeded: AtomicBool::new(false),
            reserve,
            max: bytes,
            reservation,
        });
        let data = std::ptr::from_ref(state.as_ref()).cast_mut().cast();
        isolate.set_slot(state);
        isolate.add_near_heap_limit_callback(near_limit, data);
        Self { isolate }
    }
}

impl Drop for CellIsolate {
    fn drop(&mut self) {
        // rusty_v8 drains embedder slots while disposing the isolate.
        self.isolate.remove_near_heap_limit_callback(near_limit, 0);
    }
}

unsafe extern "C" fn near_limit(data: *mut c_void, current: usize, _initial: usize) -> usize {
    // SAFETY: the cell owns the private boxed slot. Its address is stable and
    // the callback is unregistered before the slot can be destroyed.
    let state = unsafe { &*data.cast::<HeapState>() };
    let growth = state
        .max
        .saturating_sub(state.reservation.bytes.get())
        .min(16 * MIB);
    if growth > 0 && state.reservation.grow(growth) {
        return current.saturating_add(growth);
    }
    let final_extension = !state.exceeded.swap(true, Ordering::AcqRel);
    state.handle.terminate_execution();
    if final_extension {
        current.saturating_add(state.reserve)
    } else {
        current
    }
}

pub(super) fn payload_budget(scope: &v8::PinScope<'_, '_>) -> usize {
    // Forwarding JSON needs room for the source, the V8 serialization and its
    // Rust copy. Bound each conversion before materializing the complete text.
    scope
        .get_slot::<Box<HeapState>>()
        .map_or(DEFAULT_CELL_HEAP_BYTES, |state| state.max)
        / 8
}

pub(super) fn exceeded(scope: &v8::PinScope<'_, '_>) -> bool {
    scope
        .get_slot::<Box<HeapState>>()
        .is_some_and(|state| state.exceeded.load(Ordering::Acquire))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn aggregate_admission_releases_the_reservation_when_the_cell_exits() {
        let used = AtomicUsize::new(0);
        let first = Reservation::reserve(&used, 100, 50).unwrap();
        let second = Reservation::reserve(&used, 100, 50).unwrap();
        assert!(Reservation::reserve(&used, 100, 1).is_err());
        drop(first);
        assert!(Reservation::reserve(&used, 100, 50).is_ok());
        drop(second);
        assert_eq!(used.load(Ordering::Acquire), 0);
    }

    #[test]
    fn reserve_is_inside_the_heap_budget_at_each_policy_boundary() {
        assert_eq!(termination_reserve(MIN_CELL_HEAP_BYTES), 2 * MIB);
        assert_eq!(termination_reserve(DEFAULT_CELL_HEAP_BYTES), 8 * MIB);
        assert_eq!(termination_reserve(MAX_CELL_HEAP_BYTES), 8 * MIB);
    }
}
