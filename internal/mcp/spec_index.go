package mcp

import (
	"bufio"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"slaprf/internal/specs"
)

// OpenAPIOperation describes one REST endpoint parsed from internal/specs/openapi.yaml.
type OpenAPIOperation struct {
	Method      string   `json:"method"`
	Path        string   `json:"path"`
	Tag         string   `json:"tag"`
	OperationID string   `json:"operationId"`
	Summary     string   `json:"summary"`
	SpecYAML    string   `json:"specYaml,omitempty"`
	SchemaRefs  []string `json:"schemaRefs,omitempty"`
}

// AsyncAPIChannel describes one WebSocket channel parsed from internal/specs/asyncapi.yaml.
type AsyncAPIChannel struct {
	ChannelID   string   `json:"channelId"`
	Address     string   `json:"address"`
	Title       string   `json:"title"`
	SpecYAML    string   `json:"specYaml,omitempty"`
	MessageRefs []string `json:"messageRefs,omitempty"`
}

var (
	embeddedOpenAPISpec  = specs.OpenAPIYAML
	embeddedAsyncAPISpec = specs.AsyncAPIYAML

	specIndexOnce            sync.Once
	embeddedOpenAPIOperations []OpenAPIOperation
	embeddedOpenAPISchemas   map[string]string
	embeddedAsyncAPIChannels []AsyncAPIChannel
	embeddedAsyncAPIMessages map[string]string
	embeddedAsyncAPISchemas  map[string]string

	reOpenAPISchemaRef = regexp.MustCompile(`#/components/schemas/([A-Za-z0-9_.-]+)`)
	reAsyncMessageRef  = regexp.MustCompile(`#/components/messages/([A-Za-z0-9_.-]+)`)
)

func init() {
	ensureEmbeddedSpecsParsed()
}

func ensureEmbeddedSpecsParsed() {
	specIndexOnce.Do(func() {
		embeddedOpenAPIOperations, embeddedOpenAPISchemas = parseEmbeddedOpenAPI(embeddedOpenAPISpec)
		embeddedAsyncAPIChannels, embeddedAsyncAPIMessages, embeddedAsyncAPISchemas = parseEmbeddedAsyncAPI(embeddedAsyncAPISpec)
	})
}

func extractUniqueSubmatches(re *regexp.Regexp, text string) []string {
	seen := make(map[string]bool)
	var out []string
	for _, m := range re.FindAllStringSubmatch(text, -1) {
		if len(m) > 1 && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

func parseEmbeddedOpenAPI(content string) ([]OpenAPIOperation, map[string]string) {
	methods := map[string]bool{
		"get": true, "post": true, "put": true, "patch": true, "delete": true,
	}

	var (
		topSection   string
		compSection  string
		curPath      string
		pathParamBuf []string
		inPathParams bool

		curOp   *OpenAPIOperation
		opLines []string
		outOps  []OpenAPIOperation

		curSchemaName string
		schemaLines   []string
		schemas       = make(map[string]string)
	)

	flushOp := func() {
		if curOp != nil {
			full := make([]string, 0, 2+len(pathParamBuf)+len(opLines))
			full = append(full, fmt.Sprintf("%s:", curOp.Path))
			full = append(full, pathParamBuf...)
			full = append(full, opLines...)
			yamlBlock := strings.TrimRight(strings.Join(full, "\n"), "\n")
			curOp.SpecYAML = yamlBlock
			curOp.SchemaRefs = extractUniqueSubmatches(reOpenAPISchemaRef, yamlBlock)
			outOps = append(outOps, *curOp)
			curOp = nil
			opLines = nil
		}
	}

	flushSchema := func() {
		if curSchemaName != "" && len(schemaLines) > 0 {
			schemas[curSchemaName] = strings.TrimRight(strings.Join(schemaLines, "\n"), "\n")
			curSchemaName = ""
			schemaLines = nil
		}
	}

	sc := bufio.NewScanner(strings.NewReader(content))
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		line := sc.Text()
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " "))
		if indent == 0 && strings.HasSuffix(trimmed, ":") {
			flushOp()
			flushSchema()
			topSection = strings.TrimSuffix(trimmed, ":")
			compSection = ""
			curPath = ""
			pathParamBuf = nil
			inPathParams = false
			continue
		}

		switch topSection {
		case "paths":
			if indent == 2 && strings.HasSuffix(trimmed, ":") {
				flushOp()
				curPath = strings.Trim(strings.TrimSuffix(trimmed, ":"), `"'`)
				pathParamBuf = nil
				inPathParams = false
				continue
			}
			if indent == 4 && curPath != "" && strings.HasSuffix(trimmed, ":") {
				key := strings.ToLower(strings.TrimSuffix(trimmed, ":"))
				flushOp()
				if key == "parameters" {
					inPathParams = true
					pathParamBuf = []string{line}
				} else {
					inPathParams = false
					if methods[key] {
						curOp = &OpenAPIOperation{
							Method: strings.ToUpper(key),
							Path:   curPath,
						}
						opLines = []string{line}
					}
				}
				continue
			}
			if inPathParams && indent > 4 {
				pathParamBuf = append(pathParamBuf, line)
				continue
			}
			if curOp != nil && indent > 4 {
				opLines = append(opLines, line)
				if indent == 6 {
					switch {
					case strings.HasPrefix(trimmed, "tags:"):
						raw := strings.TrimSpace(strings.TrimPrefix(trimmed, "tags:"))
						raw = strings.Trim(raw, "[]")
						parts := strings.Split(raw, ",")
						if len(parts) > 0 {
							curOp.Tag = strings.Trim(strings.TrimSpace(parts[0]), `"'`)
						}
					case strings.HasPrefix(trimmed, "operationId:"):
						curOp.OperationID = strings.Trim(strings.TrimSpace(strings.TrimPrefix(trimmed, "operationId:")), `"'`)
					case strings.HasPrefix(trimmed, "summary:"):
						curOp.Summary = strings.Trim(strings.TrimSpace(strings.TrimPrefix(trimmed, "summary:")), `"'`)
					}
				}
			}

		case "components":
			if indent == 2 && strings.HasSuffix(trimmed, ":") {
				flushSchema()
				compSection = strings.TrimSuffix(trimmed, ":")
				continue
			}
			if compSection == "schemas" {
				if indent == 4 && strings.HasSuffix(trimmed, ":") {
					flushSchema()
					curSchemaName = strings.Trim(strings.TrimSuffix(trimmed, ":"), `"'`)
					schemaLines = []string{line}
					continue
				}
				if curSchemaName != "" && indent > 4 {
					schemaLines = append(schemaLines, line)
				}
			}
		}
	}
	flushOp()
	flushSchema()
	return outOps, schemas
}

func parseEmbeddedAsyncAPI(content string) ([]AsyncAPIChannel, map[string]string, map[string]string) {
	var (
		topSection  string
		compSection string

		curChan   *AsyncAPIChannel
		chanLines []string
		channels  []AsyncAPIChannel

		curItemName string
		itemLines   []string
		messages    = make(map[string]string)
		schemas     = make(map[string]string)
	)

	flushChan := func() {
		if curChan != nil {
			yamlBlock := strings.TrimRight(strings.Join(chanLines, "\n"), "\n")
			curChan.SpecYAML = yamlBlock
			curChan.MessageRefs = extractUniqueSubmatches(reAsyncMessageRef, yamlBlock)
			channels = append(channels, *curChan)
			curChan = nil
			chanLines = nil
		}
	}

	flushCompItem := func() {
		if curItemName != "" && len(itemLines) > 0 {
			yamlBlock := strings.TrimRight(strings.Join(itemLines, "\n"), "\n")
			if compSection == "messages" {
				messages[curItemName] = yamlBlock
			} else if compSection == "schemas" {
				schemas[curItemName] = yamlBlock
			}
			curItemName = ""
			itemLines = nil
		}
	}

	sc := bufio.NewScanner(strings.NewReader(content))
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		line := sc.Text()
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " "))
		if indent == 0 && strings.HasSuffix(trimmed, ":") {
			flushChan()
			flushCompItem()
			topSection = strings.TrimSuffix(trimmed, ":")
			compSection = ""
			continue
		}

		switch topSection {
		case "channels":
			if indent == 2 && strings.HasSuffix(trimmed, ":") {
				flushChan()
				curChan = &AsyncAPIChannel{
					ChannelID: strings.Trim(strings.TrimSuffix(trimmed, ":"), `"'`),
				}
				chanLines = []string{line}
				continue
			}
			if curChan != nil && indent > 2 {
				chanLines = append(chanLines, line)
				if indent == 4 {
					if strings.HasPrefix(trimmed, "address:") {
						curChan.Address = strings.Trim(strings.TrimSpace(strings.TrimPrefix(trimmed, "address:")), `"'`)
					} else if strings.HasPrefix(trimmed, "title:") {
						curChan.Title = strings.Trim(strings.TrimSpace(strings.TrimPrefix(trimmed, "title:")), `"'`)
					}
				}
			}

		case "components":
			if indent == 2 && strings.HasSuffix(trimmed, ":") {
				flushCompItem()
				compSection = strings.TrimSuffix(trimmed, ":")
				continue
			}
			if compSection == "messages" || compSection == "schemas" {
				if indent == 4 && strings.HasSuffix(trimmed, ":") {
					flushCompItem()
					curItemName = strings.Trim(strings.TrimSuffix(trimmed, ":"), `"'`)
					itemLines = []string{line}
					continue
				}
				if curItemName != "" && indent > 4 {
					itemLines = append(itemLines, line)
				}
			}
		}
	}
	flushChan()
	flushCompItem()
	return channels, messages, schemas
}
