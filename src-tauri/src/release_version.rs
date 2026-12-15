/// Matches the prerelease part of a protected desktop Beta tag.
pub(crate) fn is_beta(prerelease: &str) -> bool {
    prerelease.strip_prefix("beta.").is_some_and(|number| {
        !number.is_empty() && !number.starts_with('0') && number.bytes().all(|b| b.is_ascii_digit())
    })
}
