// Package specs embeds SlapRF's canonical OpenAPI 3.1.0 REST specification
// (`openapi.yaml`) and AsyncAPI 3.0.0 WebSocket specification (`asyncapi.yaml`)
// directly into the Go binary so the API server, MCP server, and `cmd/build-docs`
// all share a single source of truth with zero code generation.
package specs

import _ "embed"

//go:embed openapi.yaml
var OpenAPIYAML string

//go:embed asyncapi.yaml
var AsyncAPIYAML string

//go:embed SKILL.md
var SkillMarkdown string
