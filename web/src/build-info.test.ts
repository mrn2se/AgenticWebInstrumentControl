import { describe, expect, it } from "vitest";
import { REPO_URL, describeBuild, noticeLinks, versionLabel } from "./build-info";

const NONE = { release: null, commit: null, buildDate: null };

describe("describeBuild", () => {
  it("shows the release version, short commit and date", () => {
    expect(describeBuild({ release: "v0.2.4", commit: "1a2b3c4d5e6f", buildDate: "2026-11-07" })).toBe(
      "0.2.4 · 1a2b3c4 · built 2026-11-07",
    );
  });
  it("calls a build without a release tag dev, and leaves out what it does not know", () => {
    expect(describeBuild(NONE)).toBe("dev");
    expect(versionLabel(undefined)).toBe("dev");
  });
});

describe("noticeLinks", () => {
  it("links the hosted demo's own copies next to the page", () => {
    const links = noticeLinks({ hosted: true, web: NONE, server: null });
    expect(links.map((l) => l.href)).toEqual(["./THIRD-PARTY-LICENSES.txt", "./awic-web.cdx.json"]);
  });

  it("links the server's release files, its own SBOM when it knows its asset", () => {
    const links = noticeLinks({
      hosted: false,
      web: NONE,
      server: { version: "0.2.4", release: "v0.2.4", asset: "awic-linux-aarch64" },
    });
    expect(links.map((l) => l.href)).toEqual([
      `${REPO_URL}/releases/download/v0.2.4/THIRD-PARTY-LICENSES.txt`,
      `${REPO_URL}/releases/download/v0.2.4/awic-linux-aarch64.cdx.json`,
    ]);
  });

  it("falls back to the web bundle's release, and its release page for the SBOMs", () => {
    const links = noticeLinks({ hosted: false, web: { ...NONE, release: "v0.2.4" }, server: null });
    expect(links.map((l) => l.href)).toEqual([
      `${REPO_URL}/releases/download/v0.2.4/THIRD-PARTY-LICENSES.txt`,
      `${REPO_URL}/releases/tag/v0.2.4`,
    ]);
  });

  it("points a build of no release at the latest release", () => {
    const links = noticeLinks({ hosted: false, web: NONE, server: { version: "0.1.2", release: null } });
    expect(links).toEqual([{ label: expect.any(String), href: `${REPO_URL}/releases/latest` }]);
  });
});
