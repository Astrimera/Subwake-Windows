use std::io;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};
pub(super) const MAX_FRAME: usize = 1024 * 1024;

pub(super) async fn read_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> io::Result<Option<Vec<u8>>> {
    let mut frame = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err(io::ErrorKind::UnexpectedEof.into())
            };
        }
        let end = available.iter().position(|byte| *byte == b'\n');
        let take = end.map_or(available.len(), |index| index + 1);
        if frame.len() + take > MAX_FRAME {
            return Err(io::ErrorKind::InvalidData.into());
        }
        frame.extend_from_slice(&available[..take]);
        reader.consume(take);
        if end.is_some() {
            return Ok(Some(frame));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn bounds_frames_and_rejects_partial_json_at_eof() {
        let bytes = vec![b'x'; MAX_FRAME + 1];
        assert!(read_frame(&mut &bytes[..]).await.is_err());
        assert!(read_frame(&mut &b"{\"id\":1}"[..]).await.is_err());
        assert!(read_frame(&mut &b""[..]).await.unwrap().is_none());
        assert_eq!(
            read_frame(&mut &b"{}\n"[..]).await.unwrap().unwrap(),
            b"{}\n"
        );
    }
}
