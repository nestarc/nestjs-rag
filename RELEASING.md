# Releasing @nestarc/rag

## Prepare a release on main

1. Set `VERSION` to the intended semantic version. From the package root, run `npm version "$VERSION" --no-git-tag-version` to update the manifest and lockfile together.
2. Move the relevant changes in `CHANGELOG.md` from `Unreleased` to a dated section for that version. Commit the changes, get them onto `main`, and record the exact commit as `RELEASE_COMMIT`.
3. To validate without publishing, run `gh workflow run release.yaml --ref main`. The [release workflow](.github/workflows/release.yaml) runs the tests, checks the packed tarball, performs an npm publish dry run, and uploads `package.tgz` as the `npm-package` artifact. Use the successful run for your release commit. Check its SHA with `gh run view "$RUN_ID" --json headSha --jq .headSha`.

## Set up the first publication

The repository's GitHub deployment environment is `npm`. Its deployment rule allows **tags** matching `v*.*.*`. The publish job uses this environment.

For the first version, download the artifact from the validation run above. Use an npm account authorized to create packages in the `@nestarc` scope. Set `DIST_TAG` to `latest` for a stable version or `next` for a prerelease.

```sh
gh run download "$RUN_ID" --name npm-package
npm login
npm stage publish ./package.tgz --access public --tag "$DIST_TAG"
```

Approve the staged version on npm with 2FA. Wait until `npm view "@nestarc/rag@$VERSION" dist.integrity` returns its integrity value. [npm staged publishing](https://docs.npmjs.com/staged-publishing/)

In the npm package settings, add a GitHub Actions trusted publisher with owner `nestarc`, repository `nestjs-rag`, workflow filename `release.yaml`, and environment `npm`. Enable direct `npm publish`. A new trust configuration expires if its first successful OIDC publication takes more than 48 hours. Set it up close to the next new version or recreate it if it expires. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

## Tag and publish

```sh
git tag "v$VERSION" "$RELEASE_COMMIT"
git push origin "refs/tags/v$VERSION"
```

A matching tag on a commit from `main` triggers validation and publication. Stable versions use `latest` and prereleases use `next`. If the version already exists, the workflow compares its registry integrity with the tested tarball. An exact match skips the upload and allows the GitHub Release to be created, including for the first version.

After a transient failure, rerun the failed jobs for the same tag with `gh run rerun "$RUN_ID" --failed`, using the tag run's ID. An integrity mismatch stops the release. Investigate the artifact difference and prepare a new version for changed content.
