//! First-principles Newtonian & biomechanical human mouse trajectory physics engine
//! for Computer Use Ultra (matching `electron/humanTrajectory.cjs` calibrated physics).
//!
//! Integrates mouse motion at 500 Hz (`dt = 2ms`) via semi-implicit Euler under:
//!   m * dv/dt = F_muscle(t) + F_wrist_arc(t) + F_instability(t) + F_tremor(t) + F_friction(v)
//!   tau_m * dF_muscle/dt = u_control(delayed_state) + noise_HarrisWolpert - F_muscle
//!
//! Physical & human motor-control properties modeled:
//! 1. Neuromuscular activation lag (`tau_m ~ 18-29ms`) + smooth agonist recruitment curve
//!    + Harris-Wolpert signal-dependent motor noise.
//! 2. Mousepad Stribeck friction: static breakaway stiction (`F_static > F_kinetic`), smooth
//!    Stribeck curve to kinetic sliding + viscous damping; elevated normal force in `drag_mode`.
//! 3. Persistent human hand instability: continuous Ornstein-Uhlenbeck colored force drift +
//!    8-12 Hz physiological wrist micro-tremor + forearm/wrist pivot perpendicular arc force.
//! 4. High-probability natural overshoot (~60% short, ~85-90% medium/long free moves; 0% drag)
//!    arising from imperfect open-loop ballistic aim + muscle lag + cerebellar efference copy
//!    residual visual lag (`56-86ms`).
//! 5. Continuous visual-feedback micro-adjustments: eye-fixation sharpening, tangential finger
//!    stiction-breakaway tension ramp, and discrete micro-tug impulses until settled on target.

use std::f64::consts::PI;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static ENTROPY_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug)]
pub(super) struct Bounds {
    pub left: i32,
    pub top: i32,
    pub right: i32,  // exclusive
    pub bottom: i32, // exclusive
}

impl Bounds {
    pub(super) fn clamp_x(self, x: f64) -> f64 {
        let lo = self.left as f64;
        let hi = (self.right - 1).max(self.left) as f64;
        clamp_f64(x, lo, hi)
    }

    pub(super) fn clamp_y(self, y: f64) -> f64 {
        let lo = self.top as f64;
        let hi = (self.bottom - 1).max(self.top) as f64;
        clamp_f64(y, lo, hi)
    }

    pub(super) fn clamp_i32_x(self, x: i32) -> i32 {
        x.clamp(self.left, (self.right - 1).max(self.left))
    }

    pub(super) fn clamp_i32_y(self, y: i32) -> i32 {
        y.clamp(self.top, (self.bottom - 1).max(self.top))
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct PathOptions {
    pub from: (i32, i32),
    pub to: (i32, i32),
    pub bounds: Bounds,
    pub target_size: Option<(i32, i32)>,
    pub prev_angle: Option<f64>,
    pub humanize: bool,
    pub drag_mode: bool,
    pub overshoot: Option<bool>,
    pub seed: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct TrajectoryPoint {
    pub x: i32,
    pub y: i32,
    pub delay_ms: u64,
    pub movement_x: i32,
    pub movement_y: i32,
    pub t_ms: u64,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct ClickPressTiming {
    pub hold_ms: u64,
    pub after_ms: u64,
    pub slip_x: i32,
    pub slip_y: i32,
}

#[derive(Clone, Debug)]
pub(super) struct ClickTimings {
    pub pre_click_ms: u64,
    pub presses: Vec<ClickPressTiming>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ScrollChunk {
    pub delta_x: i32,
    pub delta_y: i32,
    pub delay_ms: u64,
}

struct Rng {
    state: u32,
}

impl Rng {
    fn new(seed: Option<u32>) -> Self {
        let s = match seed {
            Some(v) if v != 0 => v,
            Some(_) => 0x9e37_79b9,
            None => {
                let nanos = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos() as u64)
                    .unwrap_or(0x517c_c1b7_2722_0a95);
                let ctr = ENTROPY_COUNTER.fetch_add(1, Ordering::Relaxed);
                let mixed = nanos ^ ctr.wrapping_mul(0x9e37_79b9_7f4a_7c15);
                let folded = ((mixed >> 32) ^ mixed) as u32;
                if folded == 0 { 0x9e37_79b9 } else { folded }
            }
        };
        Self { state: s }
    }

    fn next_f64(&mut self) -> f64 {
        let mut s = self.state;
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        self.state = if s == 0 { 0x9e37_79b9 } else { s };
        (self.state as f64) / 4_294_967_296.0
    }

    fn normal(&mut self) -> f64 {
        let u1 = self.next_f64().max(1e-7);
        let u2 = self.next_f64();
        (-2.0 * u1.ln()).sqrt() * (2.0 * PI * u2).cos()
    }

    fn lognormal(&mut self, median: f64, sigma: f64, min: f64, max: f64) -> f64 {
        let z = clamp_f64(self.normal(), -3.0, 3.0);
        clamp_f64(median * (z * sigma).exp(), min, max)
    }
}

#[inline]
fn clamp_f64(val: f64, min: f64, max: f64) -> f64 {
    if !val.is_finite() {
        min
    } else if val < min {
        min
    } else if val > max {
        max
    } else {
        val
    }
}

#[inline]
fn minimum_jerk(t: f64) -> f64 {
    let u = clamp_f64(t, 0.0, 1.0);
    u * u * u * (10.0 + u * (-15.0 + 6.0 * u))
}

/// Pick a natural human landing point inside an element's screen bounding rect
/// `(left, top, width, height)` using a 2D truncated Gaussian biased subtly toward
/// the cursor approach direction while keeping safe interior margins.
pub(super) fn pick_human_point_in_rect(
    rect: (i32, i32, i32, i32),
    from: Option<(i32, i32)>,
    bounds: Bounds,
    seed: Option<u32>,
) -> (i32, i32) {
    let (left, top, raw_w, raw_h) = rect;
    let w = (raw_w.max(1)) as f64;
    let h = (raw_h.max(1)) as f64;
    let cx = left as f64 + w * 0.5;
    let cy = top as f64 + h * 0.5;

    if w < 8.0 && h < 8.0 {
        return (
            bounds.clamp_i32_x(cx.round() as i32),
            bounds.clamp_i32_y(cy.round() as i32),
        );
    }

    let mut rng = Rng::new(seed);
    let margin_x = (w * 0.24).min((w * 0.14 + 2.0).max(2.0));
    let margin_y = (h * 0.24).min((h * 0.14 + 2.0).max(2.0));
    let usable_hw = (w * 0.5 - margin_x).max(0.0);
    let usable_hh = (h * 0.5 - margin_y).max(0.0);

    let (mut bias_x, mut bias_y) = (0.0, 0.0);
    if let Some((fx, fy)) = from {
        let adx = fx as f64 - cx;
        let ady = fy as f64 - cy;
        let adist = adx.hypot(ady);
        if adist > 12.0 {
            bias_x = (adx / adist) * (usable_hw * 0.22).min(14.0);
            bias_y = (ady / adist) * (usable_hh * 0.18).min(6.0);
        }
    }

    let sigma_x = (usable_hw * 0.44).min(24.0);
    let sigma_y = (usable_hh * 0.44).min(12.0);
    let off_x = clamp_f64(bias_x + rng.normal() * sigma_x, -usable_hw, usable_hw);
    let off_y = clamp_f64(bias_y + rng.normal() * sigma_y, -usable_hh, usable_hh);

    (
        bounds.clamp_i32_x((cx + off_x).round() as i32),
        bounds.clamp_i32_y((cy + off_y).round() as i32),
    )
}

/// Generate lognormal pre-click settle, hold duration, multi-click spacing,
/// and optional safe 1px finger micro-slip during button depression.
pub(super) fn sample_human_click_timings(
    target_size: Option<(i32, i32)>,
    click_count: u8,
    seed: Option<u32>,
) -> ClickTimings {
    let mut rng = Rng::new(seed);
    let (tw, th) = target_size.unwrap_or((48, 32));
    let min_dim = tw.min(th).max(1) as f64;
    let size_factor = if min_dim < 20.0 {
        1.25
    } else if min_dim > 80.0 {
        0.85
    } else {
        1.0
    };
    let pre_click_ms = rng.lognormal(44.0 * size_factor, 0.32, 18.0, 145.0).round() as u64;
    let count = click_count.clamp(1, 3);
    let mut presses = Vec::with_capacity(count as usize);
    for c in 0..count {
        let hold_median = if c == 0 { 72.0 } else { 58.0 };
        let hold_ms = rng.lognormal(hold_median, 0.26, 34.0, 150.0).round() as u64;
        let after_ms = if c + 1 < count {
            rng.lognormal(84.0, 0.24, 46.0, 165.0).round() as u64
        } else {
            0
        };
        let can_slip = min_dim >= 24.0 && rng.next_f64() < 0.32;
        let slip_x = if can_slip {
            if rng.next_f64() < 0.5 { -1 } else { 1 }
        } else {
            0
        };
        let slip_y = if can_slip && rng.next_f64() < 0.55 {
            if rng.next_f64() < 0.65 { 1 } else { -1 }
        } else {
            0
        };
        presses.push(ClickPressTiming {
            hold_ms,
            after_ms,
            slip_x,
            slip_y,
        });
    }
    ClickTimings {
        pre_click_ms,
        presses,
    }
}

pub(super) fn sample_drag_pause_ms(median: f64, min: f64, max: f64, seed: Option<u32>) -> u64 {
    let mut rng = Rng::new(seed);
    rng.lognormal(median, 0.28, min, max).round() as u64
}

#[derive(Clone, Copy)]
struct RawSample {
    t: f64,
    x: f64,
    y: f64,
}

/// First-principles Newtonian + human neuromuscular mouse path simulator.
pub(super) fn build_human_mouse_path(opts: PathOptions) -> Vec<TrajectoryPoint> {
    let start_x = opts.bounds.clamp_x(opts.from.0 as f64);
    let start_y = opts.bounds.clamp_y(opts.from.1 as f64);
    let target_x = opts.bounds.clamp_x(opts.to.0 as f64);
    let target_y = opts.bounds.clamp_y(opts.to.1 as f64);
    let end_x = target_x.round() as i32;
    let end_y = target_y.round() as i32;

    let dx0 = target_x - start_x;
    let dy0 = target_y - start_y;
    let dist0 = dx0.hypot(dy0);

    if !opts.humanize || dist0 < 1.5 {
        return vec![TrajectoryPoint {
            x: end_x,
            y: end_y,
            delay_ms: 0,
            movement_x: end_x - start_x.round() as i32,
            movement_y: end_y - start_y.round() as i32,
            t_ms: 0,
        }];
    }

    let mut rng = Rng::new(opts.seed);
    let is_drag = opts.drag_mode;
    let allow_overshoot = !is_drag && opts.overshoot != Some(false);
    let force_overshoot = !is_drag && opts.overshoot == Some(true);

    let ux0 = dx0 / dist0;
    let uy0 = dy0 / dist0;
    let nx0 = -uy0;
    let ny0 = ux0;
    let move_angle = dy0.atan2(dx0);

    // Fitts's Law index of difficulty -> natural movement urgency & duration budget
    let (tw, th) = opts.target_size.unwrap_or((44, 44));
    let eff_target_w = clamp_f64(tw.min(th) as f64, 10.0, 180.0);
    let fitts_id = (dist0 / eff_target_w + 1.0).log2();

    let desired_duration_ms = rng.lognormal(
        if is_drag {
            210.0 + fitts_id * 82.0 + dist0.powf(0.45) * 4.2
        } else {
            85.0 + fitts_id * 62.0 + dist0.powf(0.44) * 3.4
        },
        0.14,
        if is_drag { 170.0 } else { 120.0 },
        if is_drag { 780.0 } else { 620.0 },
    );

    // 1. Physical Mouse + Mousepad + Hand Parameters (px, s)
    let mass = 0.92 + rng.next_f64() * 0.18;
    let normal_scale = if is_drag { 1.65 } else { 1.0 };
    let friction_kinetic = (340.0 + rng.next_f64() * 190.0) * normal_scale;
    let friction_static = friction_kinetic * (1.38 + rng.next_f64() * 0.24);
    let stribeck_vel = 28.0 + rng.next_f64() * 16.0;
    let viscous_damping = (if is_drag { 8.2 } else { 4.4 }) + rng.next_f64() * 1.6;
    let muscle_tau = (if is_drag { 0.026 } else { 0.018 }) + rng.next_f64() * 0.011;

    // High-probability natural overshoot (~86% medium/long, ~58% short, 0% drag)
    let will_overshoot = if force_overshoot && dist0 > 20.0 {
        true
    } else if allow_overshoot {
        let prob = if dist0 > 180.0 {
            0.86
        } else if dist0 > 85.0 {
            0.80
        } else if dist0 > 35.0 {
            0.58
        } else {
            0.30
        };
        rng.next_f64() < prob
    } else {
        false
    };

    // Imperfect open-loop ballistic aim point
    let mut ballistic_aim_x = target_x;
    let mut ballistic_aim_y = target_y;
    let mut planned_overshoot_px = 0.0;
    if will_overshoot {
        planned_overshoot_px = clamp_f64(
            rng.lognormal(3.2 + dist0.powf(0.56) * 0.42, 0.32, 3.5, 22.0),
            3.5,
            22.0,
        );
        let lat_scatter = rng.normal() * clamp_f64(1.6 + dist0 * 0.014, 1.6, 12.0);
        ballistic_aim_x = opts
            .bounds
            .clamp_x(target_x + ux0 * planned_overshoot_px + nx0 * lat_scatter);
        ballistic_aim_y = opts
            .bounds
            .clamp_y(target_y + uy0 * planned_overshoot_px + ny0 * lat_scatter);
    } else if !is_drag && dist0 > 55.0 && rng.next_f64() < 0.7 {
        let under_mag = clamp_f64(rng.lognormal(4.0 + dist0 * 0.014, 0.28, 3.0, 15.0), 3.0, 15.0);
        let lat_scatter = rng.normal() * clamp_f64(1.6 + dist0 * 0.011, 1.6, 9.0);
        ballistic_aim_x = opts
            .bounds
            .clamp_x(target_x - ux0 * under_mag + nx0 * lat_scatter);
        ballistic_aim_y = opts
            .bounds
            .clamp_y(target_y - uy0 * under_mag + ny0 * lat_scatter);
    }

    let target_ballistic_sec = clamp_f64(
        (desired_duration_ms / 1000.0) * if is_drag { 0.72 } else { 0.56 },
        0.10,
        0.42,
    );
    let base_omega = clamp_f64(
        3.65 / target_ballistic_sec,
        if is_drag { 8.8 } else { 11.2 },
        if is_drag { 16.0 } else { 22.0 },
    );
    let natural_freq = base_omega * (0.93 + rng.next_f64() * 0.14);
    let zeta_ballistic = if is_drag {
        1.12 + rng.next_f64() * 0.12
    } else if will_overshoot {
        0.90 + rng.next_f64() * 0.11
    } else {
        1.00 + rng.next_f64() * 0.09
    };
    let kp_base = mass * natural_freq * natural_freq;
    let kd_base = (2.0 * mass * zeta_ballistic * natural_freq - viscous_damping).max(1.2);

    // Delayed visuomotor ring buffer + cerebellar efference copy
    let dt = 0.002;
    let visual_delay_sec = if is_drag {
        30.0 + rng.next_f64() * 14.0
    } else {
        56.0 + rng.next_f64() * 30.0
    } / 1000.0;
    let delay_steps = ((visual_delay_sec / dt).round() as usize).max(1);
    let efference_acc = if is_drag {
        0.975
    } else if will_overshoot {
        (if dist0 > 500.0 { 0.93 } else { 0.91 }) + rng.next_f64() * 0.045
    } else {
        0.96 + rng.next_f64() * 0.03
    };

    let recruit_sec = if is_drag {
        clamp_f64(target_ballistic_sec * 0.34, 0.055, 0.115)
    } else {
        clamp_f64(target_ballistic_sec * 0.28, 0.042, 0.095)
    };

    // Forearm/wrist pivot perpendicular arc force
    let arc_scale = if is_drag { 0.22 } else { 1.0 };
    let horiz_bias = if ux0.abs() > 0.6 {
        if ny0 > 0.0 { 0.62 } else { 0.38 }
    } else {
        0.5
    };
    let wrist_sign = if rng.next_f64() < horiz_bias { 1.0 } else { -1.0 };
    let wrist_arc_coeff = clamp_f64((0.42 + rng.next_f64() * 0.58) * arc_scale, 0.0, 1.4) * wrist_sign;
    let s_curve_inflection = if !is_drag && dist0 > 170.0 && rng.next_f64() < 0.3 {
        -1.0
    } else {
        1.0
    };

    // Co-articulated departure momentum from prior movement direction
    let (mut prev_carry_x, mut prev_carry_y) = (0.0, 0.0);
    if let Some(pa) = opts.prev_angle
        && pa.is_finite()
        && !is_drag
    {
        let mut diff = pa - move_angle;
        while diff > PI {
            diff -= 2.0 * PI;
        }
        while diff < -PI {
            diff += 2.0 * PI;
        }
        if diff.abs() < PI * 0.72 {
            let carry_mag = clamp_f64(dist0 * (0.085 + rng.next_f64() * 0.06), 14.0, 68.0);
            prev_carry_x = pa.cos() * carry_mag;
            prev_carry_y = pa.sin() * carry_mag;
        }
    }

    // Continuous hand instability (OU drift + 8-12 Hz tremor + Harris-Wolpert noise)
    let ou_tau = 0.07 + rng.next_f64() * 0.05;
    let ou_sigma = if is_drag {
        380.0 + rng.next_f64() * 200.0
    } else {
        720.0 + rng.next_f64() * 420.0
    };
    let signal_noise_gain = if is_drag { 0.055 } else { 0.115 };
    let tremor_freq_x = 8.0 + rng.next_f64() * 3.8;
    let tremor_freq_y = 8.4 + rng.next_f64() * 3.8;
    let tremor_phase_x = rng.next_f64() * 2.0 * PI;
    let tremor_phase_y = rng.next_f64() * 2.0 * PI;
    let tremor_force_base = if is_drag {
        200.0 + rng.next_f64() * 120.0
    } else {
        380.0 + rng.next_f64() * 260.0
    };

    // 2. Closed-Loop 500 Hz Integration
    let mut x = start_x;
    let mut y = start_y;
    let mut vx = 0.0_f64;
    let mut vy = 0.0_f64;
    let mut fx_muscle = 0.0_f64;
    let mut fy_muscle = 0.0_f64;
    let mut ou_x = rng.normal() * 180.0;
    let mut ou_y = rng.normal() * 180.0;

    let ring_len = delay_steps + 1;
    let mut hist_x = vec![start_x; ring_len];
    let mut hist_y = vec![start_y; ring_len];
    let mut hist_vx = vec![0.0_f64; ring_len];
    let mut hist_vy = vec![0.0_f64; ring_len];
    let mut hist_idx = 0usize;

    let mut in_homing = false;
    let mut passed_ballistic_peak = false;
    let mut peak_speed_seen = 0.0_f64;
    let mut homing_start_time = 0.0_f64;
    let mut micro_pulse_cooldown = 0.0_f64;
    let mut micro_pulse_timer = 0.0_f64;
    let mut micro_pulse_fx = 0.0_f64;
    let mut micro_pulse_fy = 0.0_f64;
    let mut micro_adjustments = 0u32;
    let mut settle_accum = 0.0_f64;
    let mut stiction_int_x = 0.0_f64;
    let mut stiction_int_y = 0.0_f64;

    let eye_bias_x = rng.normal() * if is_drag { 0.4 } else { 2.6 };
    let eye_bias_y = rng.normal() * if is_drag { 0.4 } else { 2.6 };

    let sim_max_time = clamp_f64((desired_duration_ms / 1000.0) * 1.65 + 0.28, 0.55, 1.60);
    let max_sim_steps = (sim_max_time / dt).ceil() as usize;
    let mut raw_trace = Vec::with_capacity(max_sim_steps + 24);
    raw_trace.push(RawSample { t: 0.0, x, y });

    for step in 1..=max_sim_steps {
        let t = (step as f64) * dt;
        let delayed_slot = (hist_idx + 1) % ring_len;
        let raw_vis_x = hist_x[delayed_slot];
        let raw_vis_y = hist_y[delayed_slot];
        let raw_vis_vx = hist_vx[delayed_slot];
        let raw_vis_vy = hist_vy[delayed_slot];
        let vis_x = efference_acc * x + (1.0 - efference_acc) * raw_vis_x;
        let vis_y = efference_acc * y + (1.0 - efference_acc) * raw_vis_y;
        let vis_vx = efference_acc * vx + (1.0 - efference_acc) * raw_vis_vx;
        let vis_vy = efference_acc * vy + (1.0 - efference_acc) * raw_vis_vy;

        let true_err = (target_x - x).hypot(target_y - y);
        let speed = vx.hypot(vy);
        if speed > peak_speed_seen {
            peak_speed_seen = speed;
        }

        if !in_homing {
            let proj_px = (x - start_x) * ux0 + (y - start_y) * uy0;
            let proj_frac = proj_px / dist0.max(1.0);
            let along_vel = vx * ux0 + vy * uy0;
            if proj_frac > 0.52 {
                passed_ballistic_peak = true;
            }
            let aim_dist_now = (ballistic_aim_x - x).hypot(ballistic_aim_y - y);
            let reached_overshoot_apex = will_overshoot
                && proj_px > dist0 + (planned_overshoot_px * 0.62).max(2.5)
                && (along_vel < (peak_speed_seen * 0.14).max(165.0) || aim_dist_now < 5.5);
            let passed_aim_too_far = will_overshoot
                && proj_px > dist0 + (planned_overshoot_px * 1.15).max(9.0);
            let reached_aim =
                !will_overshoot && passed_ballistic_peak && aim_dist_now < (dist0 * 0.055).max(7.0);
            let stalled_near_end = passed_ballistic_peak
                && t > recruit_sec + 0.06
                && speed < 60.0
                && (!will_overshoot || proj_px > dist0 + 1.5);
            let timed_out_ballistic = t > (target_ballistic_sec * 1.9).max(0.32);

            if reached_overshoot_apex
                || passed_aim_too_far
                || reached_aim
                || stalled_near_end
                || timed_out_ballistic
            {
                in_homing = true;
                homing_start_time = t;
                micro_pulse_cooldown = if is_drag {
                    0.004
                } else {
                    0.012 + rng.next_f64() * 0.022
                };
            }
        }

        let (mut ux_cmd, mut uy_cmd) = if !in_homing {
            let aim_err_x = ballistic_aim_x - vis_x;
            let aim_err_y = ballistic_aim_y - vis_y;
            let aim_err = aim_err_x.hypot(aim_err_y);
            let launch_ramp = 0.08 + 0.92 * minimum_jerk(clamp_f64(t / recruit_sec, 0.0, 1.0));
            let mut uxc = (kp_base * aim_err_x - kd_base * vis_vx) * launch_ramp;
            let mut uyc = (kp_base * aim_err_y - kd_base * vis_vy) * launch_ramp;

            if (prev_carry_x != 0.0 || prev_carry_y != 0.0) && t < 0.14 {
                let carry_env = (-t / 0.055).exp();
                uxc += prev_carry_x * kp_base * 0.75 * carry_env;
                uyc += prev_carry_y * kp_base * 0.75 * carry_env;
            }

            let progress_frac = clamp_f64(1.0 - aim_err / dist0.max(1.0), 0.0, 1.0);
            let arc_envelope = (PI * progress_frac).sin();
            let s_flip = if s_curve_inflection < 0.0 && progress_frac > 0.58 {
                -0.55
            } else {
                1.0
            };
            let arc_force = wrist_arc_coeff
                * s_flip
                * arc_envelope
                * (620.0 + speed * 2.8 + dist0 * 6.5).min(12_000.0);
            uxc += nx0 * arc_force;
            uyc += ny0 * arc_force;
            (uxc, uyc)
        } else {
            let homing_elapsed = t - homing_start_time;
            let eye_decay = (-homing_elapsed / 0.068).exp();
            let cur_target_x = target_x + eye_bias_x * eye_decay;
            let cur_target_y = target_y + eye_bias_y * eye_decay;

            let h_err_x = cur_target_x - (0.82 * x + 0.18 * raw_vis_x);
            let h_err_y = cur_target_y - (0.82 * y + 0.18 * raw_vis_y);
            let h_err = h_err_x.hypot(h_err_y);

            let urgency = clamp_f64(1.0 + homing_elapsed * 3.8, 1.0, 3.4);
            let home_omega = clamp_f64(
                natural_freq * (if is_drag { 1.2 } else { 1.22 }) * urgency.sqrt(),
                13.0,
                28.0,
            );
            let home_zeta = if is_drag {
                1.14
            } else {
                0.92 + (homing_elapsed * 1.6).min(0.36)
            };
            let kp_home = mass * home_omega * home_omega;
            let kd_home = (2.0 * mass * home_zeta * home_omega - viscous_damping).max(1.2);

            if h_err > 0.45 && speed < 35.0 {
                let ramp_rate = friction_static * if is_drag { 8.5 } else { 10.5 };
                let denom = h_err.max(0.8);
                stiction_int_x = clamp_f64(
                    stiction_int_x + (h_err_x / denom) * ramp_rate * dt,
                    -friction_static * 2.4,
                    friction_static * 2.4,
                );
                stiction_int_y = clamp_f64(
                    stiction_int_y + (h_err_y / denom) * ramp_rate * dt,
                    -friction_static * 2.4,
                    friction_static * 2.4,
                );
            } else {
                let bleed = (-dt / 0.022).exp();
                stiction_int_x *= bleed;
                stiction_int_y *= bleed;
            }

            let mut uxc = kp_home * h_err_x - kd_home * (0.88 * vx + 0.12 * raw_vis_vx) + stiction_int_x;
            let mut uyc = kp_home * h_err_y - kd_home * (0.88 * vy + 0.12 * raw_vis_vy) + stiction_int_y;

            if micro_pulse_timer > 0.0 {
                micro_pulse_timer -= dt;
                uxc += micro_pulse_fx;
                uyc += micro_pulse_fy;
            } else if micro_pulse_cooldown > 0.0 {
                micro_pulse_cooldown -= dt;
            } else if h_err > 0.9 && h_err < 36.0 && speed < 185.0 && micro_adjustments < 6 {
                micro_adjustments += 1;
                let dir_x = h_err_x / h_err;
                let dir_y = h_err_y / h_err;
                let p_nx = -dir_y;
                let p_ny = dir_x;
                let aim_noise = if !is_drag && micro_adjustments == 1 && h_err > 4.5 {
                    rng.normal() * 0.28
                } else {
                    rng.normal() * 0.09
                };
                let pulse_mag = friction_static * (1.32 + rng.next_f64() * 0.44)
                    + h_err * if is_drag { 26.0 } else { 44.0 };
                micro_pulse_fx = (dir_x + p_nx * aim_noise) * pulse_mag;
                micro_pulse_fy = (dir_y + p_ny * aim_noise) * pulse_mag;
                micro_pulse_timer = 0.018 + rng.next_f64() * 0.014;
                micro_pulse_cooldown = 0.022 + rng.next_f64() * 0.020;
            }

            (uxc, uyc)
        };

        let max_muscle_force = if is_drag {
            clamp_f64(16_000.0 + dist0 * 35.0, 16_000.0, 48_000.0)
        } else {
            clamp_f64(24_000.0 + dist0 * 80.0, 26_000.0, 96_000.0)
        };
        let cmd_mag = ux_cmd.hypot(uy_cmd);
        if cmd_mag > max_muscle_force {
            let s = max_muscle_force / cmd_mag;
            ux_cmd *= s;
            uy_cmd *= s;
        }

        // Harris-Wolpert signal-dependent motor noise + first-order muscle lag
        let sd_noise_std = cmd_mag * signal_noise_gain * if in_homing { 0.55 } else { 1.0 };
        let sd_x = rng.normal() * sd_noise_std;
        let sd_y = rng.normal() * sd_noise_std;
        let alpha_muscle = dt / (muscle_tau + dt);
        fx_muscle += (ux_cmd + sd_x - fx_muscle) * alpha_muscle;
        fy_muscle += (uy_cmd + sd_y - fy_muscle) * alpha_muscle;

        // Continuous hand instability (OU drift + 8-12 Hz wrist tremor)
        let ou_decay = (-dt / ou_tau).exp();
        let ou_step_std = ou_sigma * (1.0 - ou_decay * ou_decay).max(0.0).sqrt();
        ou_x = ou_x * ou_decay + rng.normal() * ou_step_std;
        ou_y = ou_y * ou_decay + rng.normal() * ou_step_std;

        let instab_gain = if in_homing {
            clamp_f64(true_err / 14.0, 0.14, 0.72)
        } else {
            1.0
        };
        let f_tremor_x =
            tremor_force_base * instab_gain * (2.0 * PI * tremor_freq_x * t + tremor_phase_x).sin();
        let f_tremor_y =
            tremor_force_base * instab_gain * (2.0 * PI * tremor_freq_y * t + tremor_phase_y).sin();

        let f_applied_x = fx_muscle + ou_x * instab_gain + f_tremor_x;
        let f_applied_y = fy_muscle + ou_y * instab_gain + f_tremor_y;

        // Stribeck mousepad friction (static stiction + sliding + viscous drag)
        let applied_mag = f_applied_x.hypot(f_applied_y);
        let (ax, ay) = if speed < 4.0 {
            if applied_mag <= friction_static {
                vx *= 0.45;
                vy *= 0.45;
                (0.0, 0.0)
            } else {
                let net_mag = applied_mag - friction_kinetic;
                let ux_f = f_applied_x / applied_mag;
                let uy_f = f_applied_y / applied_mag;
                (
                    (ux_f * net_mag - viscous_damping * vx) / mass,
                    (uy_f * net_mag - viscous_damping * vy) / mass,
                )
            }
        } else {
            let v_ratio = speed / stribeck_vel;
            let f_coulomb =
                friction_kinetic + (friction_static - friction_kinetic) * (-v_ratio * v_ratio).exp();
            let fric_x = -(vx / speed) * f_coulomb - viscous_damping * vx;
            let fric_y = -(vy / speed) * f_coulomb - viscous_damping * vy;
            ((f_applied_x + fric_x) / mass, (f_applied_y + fric_y) / mass)
        };

        let prev_vx = vx;
        let prev_vy = vy;
        vx += ax * dt;
        vy += ay * dt;

        if prev_vx * vx < 0.0
            && prev_vx.abs() < friction_static * dt * 1.5
            && f_applied_x.abs() < friction_static
        {
            vx = 0.0;
        }
        if prev_vy * vy < 0.0
            && prev_vy.abs() < friction_static * dt * 1.5
            && f_applied_y.abs() < friction_static
        {
            vy = 0.0;
        }

        let unclamped_x = x + vx * dt;
        let unclamped_y = y + vy * dt;
        x = opts.bounds.clamp_x(unclamped_x);
        y = opts.bounds.clamp_y(unclamped_y);
        if (x - unclamped_x).abs() > 1e-6 {
            vx *= 0.1;
        }
        if (y - unclamped_y).abs() > 1e-6 {
            vy *= 0.1;
        }

        hist_idx = (hist_idx + 1) % ring_len;
        hist_x[hist_idx] = x;
        hist_y[hist_idx] = y;
        hist_vx[hist_idx] = vx;
        hist_vy[hist_idx] = vy;

        raw_trace.push(RawSample { t, x, y });

        let next_err = (target_x - x).hypot(target_y - y);
        let next_speed = vx.hypot(vy);
        if in_homing && next_err < 1.15 && next_speed < 40.0 {
            settle_accum += dt;
            if settle_accum >= 0.012 {
                break;
            }
        } else {
            settle_accum = 0.0;
        }
    }

    // Smooth final capture bridge if simulation ended slightly off due to max_sim_steps
    if let Some(last_raw) = raw_trace.last().copied() {
        let residual_dist = (target_x - last_raw.x).hypot(target_y - last_raw.y);
        if residual_dist > 0.6 {
            let bridge_steps = clamp_f64((residual_dist / 1.8).ceil(), 3.0, 18.0) as usize;
            let bridge_dur = (bridge_steps as f64) * 0.006;
            for b in 1..=bridge_steps {
                let frac = minimum_jerk((b as f64) / (bridge_steps as f64));
                raw_trace.push(RawSample {
                    t: last_raw.t + frac * bridge_dur,
                    x: opts.bounds.clamp_x(last_raw.x + (target_x - last_raw.x) * frac),
                    y: opts.bounds.clamp_y(last_raw.y + (target_y - last_raw.y) * frac),
                });
            }
        }
    }

    // 3. Resample 500 Hz trace at realistic ~105-120 Hz uneven HID polling cadence
    let sim_total_sec = raw_trace.last().map(|s| s.t).unwrap_or(0.04).max(0.04);
    let time_scale = clamp_f64((desired_duration_ms / 1000.0) / sim_total_sec, 0.72, 1.32);
    let final_duration_ms = clamp_f64((sim_total_sec * time_scale * 1000.0).round(), 45.0, 3000.0);

    let poll_interval_ms = if is_drag { 9.5 } else { 8.5 };
    let sample_count = clamp_f64((final_duration_ms / poll_interval_ms).round(), 12.0, 82.0) as usize;

    let mut raw_intervals = Vec::with_capacity(sample_count);
    let mut interval_sum = 0.0_f64;
    for _ in 0..sample_count {
        let jitter = 0.78 + rng.next_f64() * 0.44;
        raw_intervals.push(jitter);
        interval_sum += jitter;
    }

    let mut sampled: Vec<TrajectoryPoint> = Vec::with_capacity(sample_count);
    let mut trace_cursor = 0usize;
    let mut elapsed_ms = 0.0_f64;
    let mut emitted_ms = 0u64;
    let mut prev_x = start_x.round() as i32;
    let mut prev_y = start_y.round() as i32;

    for (i, &w) in raw_intervals.iter().enumerate() {
        let dt_ms = (w / interval_sum) * final_duration_ms;
        elapsed_ms += dt_ms;
        let is_final = i + 1 == sample_count;
        let sim_t = if is_final {
            sim_total_sec
        } else {
            clamp_f64((elapsed_ms / final_duration_ms) * sim_total_sec, 0.0, sim_total_sec)
        };

        while trace_cursor + 2 < raw_trace.len() && raw_trace[trace_cursor + 1].t < sim_t {
            trace_cursor += 1;
        }
        let a = raw_trace[trace_cursor];
        let b = raw_trace[(trace_cursor + 1).min(raw_trace.len() - 1)];
        let span = (b.t - a.t).max(1e-6);
        let alpha = clamp_f64((sim_t - a.t) / span, 0.0, 1.0);

        let x = if is_final {
            end_x
        } else {
            opts.bounds.clamp_i32_x((a.x + (b.x - a.x) * alpha).round() as i32)
        };
        let y = if is_final {
            end_y
        } else {
            opts.bounds.clamp_i32_y((a.y + (b.y - a.y) * alpha).round() as i32)
        };
        let mx = x - prev_x;
        let my = y - prev_y;
        let delay_ms = (dt_ms.round() as u64).clamp(4, 45);

        if mx == 0 && my == 0 && !sampled.is_empty() && (!is_final || (prev_x == end_x && prev_y == end_y)) {
            if let Some(prev_sample) = sampled.last_mut() {
                let next_delay = (prev_sample.delay_ms + delay_ms).clamp(4, 48);
                emitted_ms += next_delay - prev_sample.delay_ms;
                prev_sample.delay_ms = next_delay;
                prev_sample.t_ms = emitted_ms;
            }
            continue;
        }

        emitted_ms += delay_ms;
        sampled.push(TrajectoryPoint {
            x,
            y,
            delay_ms,
            movement_x: mx,
            movement_y: my,
            t_ms: emitted_ms,
        });
        prev_x = x;
        prev_y = y;
    }

    if sampled.is_empty() {
        return vec![TrajectoryPoint {
            x: end_x,
            y: end_y,
            delay_ms: 0,
            movement_x: end_x - start_x.round() as i32,
            movement_y: end_y - start_y.round() as i32,
            t_ms: 0,
        }];
    }
    sampled
}

/// Split wheel scroll steps into realistic momentum-decay bursts summing exactly
/// to `(scroll_x, scroll_y)` with progressively wider inter-tick intervals.
pub(super) fn build_human_scroll_chunks(
    scroll_x: i32,
    scroll_y: i32,
    humanize: bool,
    seed: Option<u32>,
) -> Vec<ScrollChunk> {
    if scroll_x == 0 && scroll_y == 0 {
        return Vec::new();
    }
    if !humanize || (scroll_x.abs() <= 1 && scroll_y.abs() <= 1) {
        return vec![ScrollChunk {
            delta_x: scroll_x,
            delta_y: scroll_y,
            delay_ms: 0,
        }];
    }
    let mut rng = Rng::new(seed);
    let max_mag = scroll_x.abs().max(scroll_y.abs()) as usize;
    let count = max_mag.clamp(2, 12);
    let decay = 2.1 + rng.next_f64() * 0.75;
    let mut weights = Vec::with_capacity(count);
    let mut weight_sum = 0.0_f64;
    for i in 0..count {
        let t = (i as f64 + 0.35) / (count as f64);
        let impulse = t.powf(0.55) * (-decay * t).exp();
        let w = (0.10 + impulse) * (0.86 + rng.next_f64() * 0.28);
        weights.push(w);
        weight_sum += w;
    }

    let mut out = Vec::with_capacity(count);
    let mut acc_x = 0i32;
    let mut acc_y = 0i32;
    for (i, w) in weights.iter().enumerate() {
        let frac = w / weight_sum;
        let is_last = i + 1 == count;
        let dx = if is_last {
            scroll_x - acc_x
        } else {
            ((scroll_x as f64) * frac).round() as i32
        };
        let dy = if is_last {
            scroll_y - acc_y
        } else {
            ((scroll_y as f64) * frac).round() as i32
        };
        acc_x += dx;
        acc_y += dy;
        let progress = (i as f64) / ((count.saturating_sub(1)).max(1) as f64);
        let delay_ms = if is_last {
            0
        } else {
            ((12.0 + progress * 24.0) * (0.85 + rng.next_f64() * 0.30)).round() as u64
        };
        if dx != 0 || dy != 0 {
            out.push(ScrollChunk {
                delta_x: dx,
                delta_y: dy,
                delay_ms,
            });
        }
    }
    if out.is_empty() {
        out.push(ScrollChunk {
            delta_x: scroll_x,
            delta_y: scroll_y,
            delay_ms: 0,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Bounds = Bounds {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1080,
    };

    #[test]
    fn humanize_false_jumps_in_single_step() {
        let pts = build_human_mouse_path(PathOptions {
            from: (50, 80),
            to: (700, 420),
            bounds: SCREEN,
            target_size: None,
            prev_angle: None,
            humanize: false,
            drag_mode: false,
            overshoot: None,
            seed: Some(1),
        });
        assert_eq!(pts.len(), 1);
        assert_eq!((pts[0].x, pts[0].y), (700, 420));
        assert_eq!(pts[0].delay_ms, 0);
    }

    #[test]
    fn high_probability_bounded_overshoot_and_homing_micro_adjustments() {
        let trials = 40u32;
        let mut overshoot_count = 0u32;
        let mut reversal_count = 0u32;
        let mut max_over = 0.0_f64;
        let dx = 420.0_f64;
        let dy = 140.0_f64;
        let dist = dx.hypot(dy);
        let ux = dx / dist;
        let uy = dy / dist;

        for s in 1..=trials {
            let pts = build_human_mouse_path(PathOptions {
                from: (140, 180),
                to: (560, 320),
                bounds: SCREEN,
                target_size: Some((48, 32)),
                prev_angle: None,
                humanize: true,
                drag_mode: false,
                overshoot: None,
                seed: Some(2000 + s),
            });
            assert!(pts.len() >= 14);
            let last = pts.last().unwrap();
            assert_eq!((last.x, last.y), (560, 320));
            let delay_sum: u64 = pts.iter().map(|p| p.delay_ms).sum();
            assert_eq!(last.t_ms, delay_sum);

            let mut local_over = 0.0_f64;
            let mut reversed = false;
            for p in &pts {
                assert!(p.x >= 0 && p.x < 1920 && p.y >= 0 && p.y < 1080);
                let proj = (p.x - 140) as f64 * ux + (p.y - 180) as f64 * uy;
                if proj - dist > local_over {
                    local_over = proj - dist;
                }
                if local_over > 2.0 && (p.movement_x as f64 * ux + p.movement_y as f64 * uy) < 0.0 {
                    reversed = true;
                }
            }
            if local_over > 1.5 {
                overshoot_count += 1;
            }
            if reversed {
                reversal_count += 1;
            }
            max_over = max_over.max(local_over);

            // Delicate micro-adjustment tail
            let tail = &pts[pts.len() * 3 / 4..];
            let avg_tail: f64 = tail
                .iter()
                .map(|p| (p.movement_x as f64).hypot(p.movement_y as f64))
                .sum::<f64>()
                / (tail.len() as f64);
            assert!(avg_tail <= 6.5, "tail step too coarse: {avg_tail:.2}");
        }

        assert!(
            overshoot_count * 100 / trials >= 65,
            "expected >=65% overshoot, got {overshoot_count}/{trials}"
        );
        assert!(
            reversal_count * 100 / trials >= 55,
            "expected >=55% pullback reversal, got {reversal_count}/{trials}"
        );
        assert!(max_over <= 45.0, "overshoot out of human range: {max_over:.1}px");
    }

    #[test]
    fn drag_mode_has_zero_wild_overshoot_and_exact_landing() {
        for s in 1..=20u32 {
            let pts = build_human_mouse_path(PathOptions {
                from: (100, 200),
                to: (500, 200),
                bounds: SCREEN,
                target_size: None,
                prev_angle: None,
                humanize: true,
                drag_mode: true,
                overshoot: Some(false),
                seed: Some(900 + s),
            });
            assert!(pts.len() >= 10);
            let last = pts.last().unwrap();
            assert_eq!((last.x, last.y), (500, 200));
            let max_x = pts.iter().map(|p| p.x).max().unwrap();
            assert!(max_x <= 503, "unexpected drag overshoot max_x={max_x}");
        }
    }

    #[test]
    fn scroll_chunks_preserve_exact_step_sum() {
        let chunks = build_human_scroll_chunks(-3, 12, true, Some(42));
        assert!(chunks.len() >= 2);
        let sum_x: i32 = chunks.iter().map(|c| c.delta_x).sum();
        let sum_y: i32 = chunks.iter().map(|c| c.delta_y).sum();
        assert_eq!((sum_x, sum_y), (-3, 12));
    }

    #[test]
    fn gaussian_landing_stays_safely_inside_rect() {
        let rect = (200, 300, 160, 44);
        for s in 1..=30u32 {
            let (x, y) = pick_human_point_in_rect(rect, Some((80, 310)), SCREEN, Some(s));
            assert!((204..=356).contains(&x), "x={x} out of safe margin");
            assert!((304..=340).contains(&y), "y={y} out of safe margin");
        }
    }
}
