//! What this executable is: its release, commit and build date, and where
//! the license notices and SBOM of what it compiles in are published. Read by
//! `awic --version`, `awic info` and `GET /api/health` (the web UI's About
//! dialog).
//!
//! CI sets `AWIC_RELEASE_TAG` (a release only), `AWIC_COMMIT`,
//! `AWIC_BUILD_DATE` and `AWIC_ASSET` when it builds; the Makefile sets
//! `AWIC_COMMIT`. A plain `cargo build` sets none of them, which keeps it
//! reproducible, and is a `dev` build.

pub const REPO_URL: &str = "https://github.com/mrn2se/AgenticWebInstrumentControl";

/// The release tag this executable was built for (`v0.2.4`). Without one the
/// crate version is only a placeholder, so it is not shown as the version.
pub const RELEASE: Option<&str> = non_empty(option_env!("AWIC_RELEASE_TAG"));
pub const COMMIT: Option<&str> = non_empty(option_env!("AWIC_COMMIT"));
/// `YYYY-MM-DD`.
pub const BUILD_DATE: Option<&str> = non_empty(option_env!("AWIC_BUILD_DATE"));
/// The release asset this executable is (`awic-linux-x86_64`), for its SBOM.
pub const ASSET: Option<&str> = non_empty(option_env!("AWIC_ASSET"));

/// CI passes an unset value as an empty string.
const fn non_empty(v: Option<&'static str>) -> Option<&'static str> {
    match v {
        Some(s) if !s.is_empty() => Some(s),
        _ => None,
    }
}

/// `0.2.4` for a release, else `dev`.
pub fn version_label(release: Option<&str>) -> &str {
    match release {
        Some(tag) => tag.strip_prefix('v').unwrap_or(tag),
        None => "dev",
    }
}

/// `awic 0.2.4 (1a2b3c4, built 2026-11-07)`: what `--version` prints.
pub fn version_line(release: Option<&str>, commit: Option<&str>, date: Option<&str>) -> String {
    let mut line = format!("awic {}", version_label(release));
    let details: Vec<String> = [
        commit.map(|c| c.chars().take(7).collect()),
        date.map(|d| format!("built {d}")),
    ]
    .into_iter()
    .flatten()
    .collect();
    if !details.is_empty() {
        line.push_str(&format!(" ({})", details.join(", ")));
    }
    line
}

/// The license notices and SBOM: exact files for a release, else the latest
/// release, the closest published match.
pub fn notice_urls(release: Option<&str>, asset: Option<&str>) -> (String, String) {
    match release {
        Some(tag) => {
            let download = format!("{REPO_URL}/releases/download/{tag}");
            let sbom = match asset {
                Some(asset) => format!("{download}/{asset}.cdx.json"),
                None => format!("{REPO_URL}/releases/tag/{tag}"),
            };
            (format!("{download}/THIRD-PARTY-LICENSES.txt"), sbom)
        }
        None => {
            let latest = format!("{REPO_URL}/releases/latest");
            (latest.clone(), latest)
        }
    }
}

/// What `awic info` prints.
pub fn info_text(
    release: Option<&str>,
    commit: Option<&str>,
    date: Option<&str>,
    asset: Option<&str>,
) -> String {
    let (licenses, sbom) = notice_urls(release, asset);
    let mut out = format!("awic {}\n", version_label(release));
    if release.is_none() {
        out.push_str("  development build (not a release)\n");
    }
    if let Some(asset) = asset {
        out.push_str(&format!("  executable  {asset}\n"));
    }
    out.push_str(&format!("  commit      {}\n", commit.unwrap_or("unknown")));
    out.push_str(&format!("  built       {}\n", date.unwrap_or("unknown")));
    out.push_str(&format!("  source      {REPO_URL}\n"));
    out.push_str(&format!("  licenses    {licenses}\n"));
    out.push_str(&format!("  sbom        {sbom}"));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_release_shows_its_version_and_links_its_own_files() {
        assert_eq!(
            version_line(Some("v0.2.4"), Some("1a2b3c4d5e"), Some("2026-11-07")),
            "awic 0.2.4 (1a2b3c4, built 2026-11-07)"
        );
        let (licenses, sbom) = notice_urls(Some("v0.2.4"), Some("awic-linux-armv7"));
        assert_eq!(
            licenses,
            format!("{REPO_URL}/releases/download/v0.2.4/THIRD-PARTY-LICENSES.txt")
        );
        assert_eq!(
            sbom,
            format!("{REPO_URL}/releases/download/v0.2.4/awic-linux-armv7.cdx.json")
        );
        assert_eq!(
            notice_urls(Some("v0.2.4"), None).1,
            format!("{REPO_URL}/releases/tag/v0.2.4")
        );
    }

    #[test]
    fn a_dev_build_says_so_and_points_at_the_latest_release() {
        assert_eq!(version_line(None, None, None), "awic dev");
        let text = info_text(None, None, None, None);
        assert!(text.starts_with("awic dev\n  development build"));
        assert!(text.contains(&format!("licenses    {REPO_URL}/releases/latest")));
        assert!(text.contains("commit      unknown"));
    }
}
