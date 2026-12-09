//! Replaces a credential's accidental echoes in a response's text: the value
//! itself, with any of its bytes percent-escaped in either hex case, and its
//! standard or URL-safe base64, padded or not, for values of 8 bytes or more.
//! Nothing else is recognized: no other encoding, transformation or
//! composition. One pass over the original text, longest match first; the
//! marker it writes is never scanned again.
//!
//! Work is counted, one step per input byte looked at, compared or consumed
//! and per alternative explored, and the whole response is refused when the
//! budget or the output limit runs out, never treated as "no match".

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use zeroize::Zeroizing;

pub(crate) const MARKER: &[u8] = b"[REDACTED]";
/// Steps for one whole response, its headers included.
pub(crate) const BUDGET: u64 = 256 * 1024 * 1024;
/// Shorter values have too little base64 to tell from ordinary text.
const MIN_BASE64: usize = 8;

/// Why a response can't be returned.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refused {
    Work,
    Output,
}

/// What one response may still spend.
pub(crate) struct Work(u64);
impl Work {
    pub(crate) fn new() -> Self {
        Self(BUDGET)
    }
    fn spend(&mut self, steps: u64) -> Result<(), Refused> {
        self.0 = self.0.checked_sub(steps).ok_or(Refused::Work)?;
        Ok(())
    }
}

pub(crate) struct Scrubber {
    secret: Zeroizing<Vec<u8>>,
    /// Distinct base64 spellings, none of them the value itself.
    encoded: Vec<Zeroizing<Vec<u8>>>,
    /// Bytes a match can start with, as text appears and ASCII-lowercased.
    starts: [bool; 256],
    folded_starts: [bool; 256],
}

impl Scrubber {
    /// `secret` is a saved credential: 1–512 visible ASCII bytes.
    pub(crate) fn new(secret: &[u8]) -> Self {
        let mut encoded: Vec<Zeroizing<Vec<u8>>> = Vec::new();
        if secret.len() >= MIN_BASE64 {
            for engine in [&STANDARD, &STANDARD_NO_PAD, &URL_SAFE, &URL_SAFE_NO_PAD] {
                let spelling = Zeroizing::new(engine.encode(secret).into_bytes());
                if spelling.as_slice() != secret && !encoded.contains(&spelling) {
                    encoded.push(spelling);
                }
            }
        }
        let mut starts = [false; 256];
        let mut folded_starts = [false; 256];
        let first = std::iter::once(secret.first().copied())
            .chain(encoded.iter().map(|e| e.first().copied()))
            .flatten()
            .chain(*b"%");
        for byte in first {
            starts[byte as usize] = true;
            folded_starts[byte.to_ascii_lowercase() as usize] = true;
        }
        Self {
            secret: Zeroizing::new(secret.to_vec()),
            encoded,
            starts,
            folded_starts,
        }
    }

    /// `input` with every echo replaced by [`MARKER`], at most `limit` bytes.
    pub(crate) fn scrub(
        &self,
        input: &[u8],
        limit: usize,
        work: &mut Work,
    ) -> Result<Vec<u8>, Refused> {
        let mut output = Vec::with_capacity(input.len().min(limit));
        let mut pending = Vec::new();
        let mut copied = 0;
        let mut at = 0;
        while at < input.len() {
            match self.match_at(input, at, false, work, &mut pending)? {
                Some(end) => {
                    push(&mut output, &input[copied..at], limit)?;
                    push(&mut output, MARKER, limit)?;
                    at = end;
                    copied = end;
                }
                None => at += 1,
            }
        }
        push(&mut output, &input[copied..], limit)?;
        Ok(output)
    }

    /// Whether `input` holds an echo, comparing ASCII case-insensitively, as
    /// for a header name that has already been lowercased.
    pub(crate) fn appears_folded(&self, input: &[u8], work: &mut Work) -> Result<bool, Refused> {
        let mut pending = Vec::new();
        for at in 0..input.len() {
            if self
                .match_at(input, at, true, work, &mut pending)?
                .is_some()
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The end of the longest echo starting at `at`. `pending` is scratch
    /// for [`Self::escaped_end`], reused across one response's positions.
    fn match_at(
        &self,
        input: &[u8],
        at: usize,
        fold: bool,
        work: &mut Work,
        pending: &mut Vec<(usize, usize)>,
    ) -> Result<Option<usize>, Refused> {
        work.spend(1)?;
        let starts = if fold {
            &self.folded_starts
        } else {
            &self.starts
        };
        let byte = if fold {
            input[at].to_ascii_lowercase()
        } else {
            input[at]
        };
        if !starts[byte as usize] {
            return Ok(None);
        }
        // Only the value's first byte or an escape can begin its spelling.
        let raw = self
            .secret
            .first()
            .is_some_and(|&first| eq(input[at], first, fold));
        let mut longest = if raw || byte == b'%' {
            self.escaped_end(input, at, fold, work, pending)?
        } else {
            None
        };
        for spelling in &self.encoded {
            let end = at + spelling.len();
            let Some(text) = input.get(at..end) else {
                continue;
            };
            let mut same = true;
            for (a, b) in text.iter().zip(spelling.iter()) {
                work.spend(1)?;
                if !eq(*a, *b, fold) {
                    same = false;
                    break;
                }
            }
            if same && longest.is_none_or(|longest| end > longest) {
                longest = Some(end);
            }
        }
        Ok(longest)
    }

    /// The end of the longest spelling of the value starting at `at`, each
    /// byte literal or `%XY`. Only a `%` in the value can be either at once;
    /// each such choice is explored, its alternative kept on `pending`, no
    /// deeper than the value's count of `%`, so most values never use it.
    fn escaped_end(
        &self,
        input: &[u8],
        at: usize,
        fold: bool,
        work: &mut Work,
        pending: &mut Vec<(usize, usize)>,
    ) -> Result<Option<usize>, Refused> {
        pending.clear();
        let mut longest = None;
        let mut first = Some((0usize, at));
        while let Some((mut index, mut cursor)) = first.take().or_else(|| pending.pop()) {
            loop {
                let Some(&want) = self.secret.get(index) else {
                    if longest.is_none_or(|longest| cursor > longest) {
                        longest = Some(cursor);
                    }
                    break;
                };
                work.spend(1)?;
                let literal = input.get(cursor).is_some_and(|&b| eq(b, want, fold));
                let escaped = input.get(cursor) == Some(&b'%')
                    && input
                        .get(cursor + 1..cursor + 3)
                        .and_then(decode)
                        .is_some_and(|b| eq(b, want, fold));
                match (literal, escaped) {
                    (true, true) => {
                        work.spend(1)?;
                        pending.push((index + 1, cursor + 3));
                        index += 1;
                        cursor += 1;
                    }
                    (true, false) => {
                        index += 1;
                        cursor += 1;
                    }
                    (false, true) => {
                        work.spend(2)?;
                        index += 1;
                        cursor += 3;
                    }
                    (false, false) => break,
                }
            }
        }
        Ok(longest)
    }
}

fn eq(a: u8, b: u8, fold: bool) -> bool {
    if fold {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

/// The byte two hex digits spell.
pub(crate) fn decode(hex: &[u8]) -> Option<u8> {
    let digit = |b: u8| (b as char).to_digit(16);
    Some((digit(hex[0])? * 16 + digit(hex[1])?) as u8)
}

fn push(output: &mut Vec<u8>, bytes: &[u8], limit: usize) -> Result<(), Refused> {
    if output.len() + bytes.len() > limit {
        return Err(Refused::Output);
    }
    output.extend_from_slice(bytes);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scrub(secret: &str, input: &str) -> Result<String, Refused> {
        Scrubber::new(secret.as_bytes())
            .scrub(input.as_bytes(), 1 << 20, &mut Work::new())
            .map(|bytes| String::from_utf8(bytes).unwrap())
    }

    #[test]
    fn replaces_raw_percent_and_base64_echoes() {
        let secret = "sk/Te+st~9%x";
        let b64 = STANDARD.encode(secret);
        let url = URL_SAFE_NO_PAD.encode(secret);
        let partly = "sk%2fTe%2Bst~9%25x";
        let input =
            format!("a {secret} b {partly} c sk%2F%54e%2bst%7E9%x d {b64} e {url} f é{secret}é");
        assert_eq!(
            scrub(secret, &input).unwrap(),
            "a [REDACTED] b [REDACTED] c [REDACTED] d [REDACTED] e [REDACTED] f é[REDACTED]é"
        );
        // A near miss is left alone, and the marker isn't scanned again.
        assert_eq!(
            scrub(secret, "sk/Te+st~9%y sk%2").unwrap(),
            "sk/Te+st~9%y sk%2"
        );
        assert_eq!(scrub("E", "EDGE").unwrap(), "[REDACTED]DG[REDACTED]");
    }

    #[test]
    fn short_values_have_no_base64_spelling() {
        let secret = "abc1234";
        let b64 = STANDARD.encode(secret);
        assert_eq!(scrub(secret, &b64).unwrap(), b64);
    }

    #[test]
    fn a_literal_percent_takes_the_longest_spelling() {
        // `%25` is the escaped `%`, not a literal one followed by "25".
        assert_eq!(scrub("%", "a%25b%c").unwrap(), "a[REDACTED]b[REDACTED]c");
        assert_eq!(scrub("%25", "%25 %2525").unwrap(), "[REDACTED] [REDACTED]");
    }

    #[test]
    fn header_names_compare_case_insensitively() {
        let scrubber = Scrubber::new(b"Dummy-Key-123");
        let mut work = Work::new();
        assert!(scrubber
            .appears_folded(b"x-dummy-key-123-id", &mut work)
            .unwrap());
        assert!(!scrubber.appears_folded(b"x-request-id", &mut work).unwrap());
    }

    #[test]
    fn refuses_rather_than_grow_or_overspend() {
        let expanding = "a".repeat(1000);
        let scrubber = Scrubber::new(b"a");
        assert_eq!(
            scrubber.scrub(expanding.as_bytes(), 5000, &mut Work::new()),
            Err(Refused::Output)
        );
        // Every position nearly matches a long value: the budget runs out.
        let secret = format!("{}b", "a".repeat(511));
        let input = "a".repeat(1 << 16);
        assert_eq!(
            Scrubber::new(secret.as_bytes()).scrub(input.as_bytes(), 1 << 21, &mut Work(1 << 24)),
            Err(Refused::Work)
        );
        // Escapes and the alternatives a `%` opens are counted too.
        let input = "%25".repeat(64);
        let mut work = Work(100);
        assert_eq!(
            Scrubber::new("%".repeat(60).as_bytes()).scrub(input.as_bytes(), 1 << 20, &mut work),
            Err(Refused::Work)
        );
    }

    #[test]
    fn an_ordinary_large_response_passes_with_its_echoes_replaced() {
        // A long, unrepetitive credential against 15 MiB of ordinary JSON.
        let secret: String = (0..200)
            .map(|i| {
                char::from(
                    b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
                        [(i * 37 + i / 7) % 57],
                )
            })
            .collect();
        let mut body = String::from("[");
        let mut i = 0;
        while body.len() < 15 * 1024 * 1024 {
            body.push_str(&format!(
                r#"{{"id":{i},"name":"Item {i}","note":"50% off, see https://example.test/items/{i}?q=a%20b","tags":["sale","new"]}},"#
            ));
            i += 1;
        }
        body.push_str(&format!(r#"{{"echo":"{secret}"}}]"#));
        let scrubbed = Scrubber::new(secret.as_bytes())
            .scrub(body.as_bytes(), 16 * 1024 * 1024, &mut Work::new())
            .unwrap();
        let scrubbed = String::from_utf8(scrubbed).unwrap();
        assert!(scrubbed.ends_with(r#"{"echo":"[REDACTED]"}]"#));
        assert_eq!(scrubbed.len(), body.len() - secret.len() + MARKER.len());
    }
}
