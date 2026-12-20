/**
 * Version, commit and license links for the About dialog.
 *
 * The web build stamps itself (vite.config.ts `__AWIC_BUILD__`); the server
 * reports its own build at `/api/health`. A release build knows its tag, so it
 * links that release's license notices and SBOMs exactly. The hosted demo
 * carries its own notices next to the page (CI copies them into the site).
 * Anything else (a local or main-branch build) points at the latest release,
 * which is the closest published match.
 */

export interface WebBuild {
  readonly release: string | null;
  readonly commit: string | null;
  readonly buildDate: string | null;
}

/** `GET /api/health`, as far as the About dialog reads it. */
export interface ServerBuild {
  readonly version: string;
  readonly release?: string | null;
  readonly commit?: string | null;
  readonly build_date?: string | null;
  readonly asset?: string | null;
}

declare const __AWIC_BUILD__: WebBuild | undefined;

/** This web bundle's build; under vitest (no `define`) everything is unknown. */
export const WEB_BUILD: WebBuild =
  typeof __AWIC_BUILD__ !== "undefined" ? __AWIC_BUILD__ : { release: null, commit: null, buildDate: null };

export const REPO_URL = "https://github.com/mrn2se/AgenticWebInstrumentControl";

export interface NoticeLink {
  readonly label: string;
  readonly href: string;
}

/** `v0.2.4` → `0.2.4`; a non-release build is `dev`. */
export function versionLabel(release: string | null | undefined): string {
  return release ? release.replace(/^v/, "") : "dev";
}

/** One line for a build: `0.2.4 · 1a2b3c4 · built 2026-11-07`. */
export function describeBuild(b: { release: string | null; commit: string | null; buildDate: string | null }): string {
  const parts = [versionLabel(b.release)];
  if (b.commit) parts.push(b.commit.slice(0, 7));
  if (b.buildDate) parts.push(`built ${b.buildDate}`);
  return parts.join(" · ");
}

/**
 * Where the license notices and SBOM of what is running are.
 *
 * `hosted` is the GitHub Pages demo, which serves both next to the page. Else
 * the server's release tag wins (it is the executable the web UI is compiled
 * into), then the web bundle's own; with neither, the latest release.
 */
export function noticeLinks(opts: {
  hosted: boolean;
  web: WebBuild;
  server: ServerBuild | null;
}): NoticeLink[] {
  if (opts.hosted) {
    return [
      { label: "Third-party licenses", href: "./THIRD-PARTY-LICENSES.txt" },
      { label: "SBOM (CycloneDX)", href: "./awic-web.cdx.json" },
    ];
  }
  const tag = opts.server?.release || opts.web.release;
  if (!tag) {
    return [{ label: "Third-party licenses and SBOMs (latest release)", href: `${REPO_URL}/releases/latest` }];
  }
  const download = `${REPO_URL}/releases/download/${encodeURIComponent(tag)}`;
  const asset = opts.server?.release ? opts.server.asset : null;
  return [
    { label: "Third-party licenses", href: `${download}/THIRD-PARTY-LICENSES.txt` },
    asset
      ? { label: "SBOM (CycloneDX)", href: `${download}/${encodeURIComponent(asset)}.cdx.json` }
      : { label: "SBOMs (release files)", href: `${REPO_URL}/releases/tag/${encodeURIComponent(tag)}` },
  ];
}
