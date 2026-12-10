# Changesets

This directory contains release notes for `@clerk/mcp-tools`. Add one with
`pnpm changeset`; use `pnpm changeset:empty` when a change should not publish a
new package version.

The release workflow turns pending changesets into a version PR. Merging that
PR publishes the package and its corresponding Git tag.

## Canary releases

Pushes to `main` trigger prerelease publishing under the npm `canary` dist-tag.
To try merged changes before the next stable release, run
`pnpm add @clerk/mcp-tools@canary --save-exact`.

## Snapshot releases

A snapshot publishes a pull request's head commit to npm so that you can try it in
another project before it merges. It never changes `latest`.

1. Comment `!snapshot` on the pull request. You must be a member of the Clerk
   organization with push access to this repository, and the branch must be in this
   repository, not a fork.
2. The comment gets an eyes reaction and starts a separate "Release" run on `main`, which
   does the build and the publish. A few minutes later a reply gives the version, such as
   `1.1.0-snapshot.v20261209192131`, and the commit it was built from.
3. Install that exact version: `pnpm add @clerk/mcp-tools@<version> --save-exact`.

Do not install `@clerk/mcp-tools@snapshot`: that tag moves each time anyone publishes a
snapshot. If your project sets pnpm's `minimumReleaseAge`, add the exact version to
`minimumReleaseAgeExclude`.

Snapshots do not run lint, type checks, or tests, and their versions stay on npm.
