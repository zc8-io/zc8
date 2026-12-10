# Contributing to zc8

zc8 is licensed under [Apache-2.0](LICENSE); a contribution is licensed under the same terms
(Apache-2.0 section 5). There is no CLA. Sign off every commit instead -- the
[Developer Certificate of Origin](https://developercertificate.org/), your statement that you
may submit the change:

```sh
git commit -s   # adds "Signed-off-by: Your Name <you@example.com>"
```

Before a pull request: `go build ./... && go vet ./... && go test ./...` for Go changes, and the
type checks and tests of the app you changed (see `CLAUDE.md`). Decisions that change the
architecture are recorded in `apps/docs/src/content/docs/engineering/decisions.md`.

The name "zc8" is a trademark: see [TRADEMARKS.md](TRADEMARKS.md).
