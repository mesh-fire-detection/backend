<!-- Title: a Conventional Commit that says what changes for someone who has not seen the issue or the code, such as `fix(nodes): show a gateway's last packet`. It becomes the commit on main. -->

## What changed

<!-- Plain words first: what this does and who it is for. Link the issue: Fixes #N, or Fixes mesh-fire-detection/discussions#N. -->

## How it was checked

<!-- What you ran and what happened. For a route, an example request and response. -->

Migration: no
Changes the web–backend contract: no

<!-- Migration: yes when this adds a file under migrations/; say so in docs/CHANGELOG.md under Unreleased too.
Changes the web–backend contract: yes when src/mesh/network/schema.ts changes. Keep it additive (the live website must still work), and bump the pinned web commit in .github/workflows/ci.yml in this pull request. -->
