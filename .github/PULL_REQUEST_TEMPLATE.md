## Summary

<!-- Describe what this Pull Request changes and why. Link any related Issue (e.g. Fixes #123). -->

## Verification

- [ ] Ran `go test ./...` locally (Go and TypeScript unit suites pass).
- [ ] Reverted any timestamp-only diff in `internal/api/generated/version.json`.
- [ ] Updated `internal/specs/openapi.yaml` and `internal/specs/asyncapi.yaml` (if `/v1` HTTP or WebSocket contracts changed).
- [ ] Added or updated automated tests covering the change.

## License Acceptance and CLA (Required)

- [ ] I have read **[CONTRIBUTING.md](../CONTRIBUTING.md)** and **[CLA.md](../CLA.md)**.
- [ ] I accept SlapRF's dual licensing (**[LICENSE-GPL](../LICENSE-GPL)** and **[LICENSE-FAIR-SOURCE](../LICENSE-FAIR-SOURCE)**), agree not to contest or dispute the repository's licenses, and confirm that my Contribution contains no incompatible third-party code.
- [ ] I have signed (or will reply on this PR to sign) the **[SlapRF Contributor License Agreement (`CLA.md`)](../CLA.md)**:
  > First-time contributors: once this PR is opened, post a comment with the exact line:
  > `I have read the SlapRF Contributor License Agreement (CLA.md) and I hereby sign and accept the CLA.`
