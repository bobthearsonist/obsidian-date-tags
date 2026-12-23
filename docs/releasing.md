# Releasing Date Tags Automation

Merging a version bump to `main` publishes the release. The **Release** workflow tests and builds the plugin, creates GitHub Artifact Attestations for `main.js` and `manifest.json`, and publishes a GitHub release with both files attached. A push to `main` that does not change the version publishes nothing.

## Release a version

1. On a branch, run `npm version patch` (or `minor`, `major`, or an exact version). It updates `package.json`, `package-lock.json`, `manifest.json`, and `versions.json`, without creating a commit or tag. To require a newer Obsidian version, change `minAppVersion` in `manifest.json` first.
2. Replace the contents of `release-notes.md`. The first line must be `# ` followed by the new version; the rest becomes the text of the GitHub release. Notes for earlier versions stay on the [releases page](https://github.com/bobthearsonist/obsidian-date-tags/releases).
3. Run `npm test` and `npm run build`, and commit `main.js` if the build changed it.
4. Open a pull request and merge it once CI passes. There is no further confirmation: merging publishes the version.

Do not create releases or tags by hand: those releases have no attestations.

## Verify the release

Wait for the **Release** workflow to succeed, then download both assets and check their attestations:

```sh
gh release download <version> --repo bobthearsonist/obsidian-date-tags --dir release-check
gh attestation verify release-check/main.js --repo bobthearsonist/obsidian-date-tags
gh attestation verify release-check/manifest.json --repo bobthearsonist/obsidian-date-tags
```

## Update the Obsidian directory

The directory [checks for new releases periodically](https://docs.obsidian.md/community-directory/faq), but Obsidian does not say how often, and offers no API to trigger a check. To update the listing without waiting:

1. Open the plugin entry under **Account > Plugins** on [community.obsidian.md](https://community.obsidian.md/account/plugins).
2. Open the **...** menu and select **Check for new releases**. The automated review takes a few minutes. The listing updates by itself once the review passes.
3. Open the public [Date Tags Automation listing](https://community.obsidian.md/plugins/date-tags) and confirm it shows the new version.

To preview the review before releasing, select **Review branch** on the plugin entry.

## If a release fails

Before the release is published, nothing has reached users: merge a fix, or re-run the newest **Release** run. After it is published, release a new patch version instead of replacing its files.
