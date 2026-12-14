package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"slaprf/internal/specs"
)

func runSkillSubcommand(args []string, stdout, stderr io.Writer) int {
	action := "install"
	rest := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		action = strings.ToLower(strings.TrimSpace(args[0]))
		rest = args[1:]
	}

	switch action {
	case "print", "show":
		_, _ = io.WriteString(stdout, specs.SkillMarkdown)
		return 0

	case "install":
		fs := flag.NewFlagSet("slaprf skill install", flag.ContinueOnError)
		fs.SetOutput(stderr)
		targetFlag := fs.String("target", "all", "Target agent skill directory: all, antigravity, claude, codex, or custom (with -dir)")
		dirFlag := fs.String("dir", "", "Optional explicit skill folder path where SKILL.md will be written")
		if err := fs.Parse(rest); err != nil {
			return 2
		}

		var targets []string
		if strings.TrimSpace(*dirFlag) != "" {
			targets = append(targets, strings.TrimSpace(*dirFlag))
		} else {
			home, err := os.UserHomeDir()
			if err != nil || strings.TrimSpace(home) == "" {
				fmt.Fprintf(stderr, "slaprf skill install: unable to resolve user home directory (pass -dir <path>): %v\n", err)
				return 1
			}
			switch strings.ToLower(strings.TrimSpace(*targetFlag)) {
			case "all", "":
				targets = append(targets,
					filepath.Join(home, ".gemini", "antigravity", "skills", "slaprf"),
					filepath.Join(home, ".claude", "skills", "slaprf"),
					filepath.Join(home, ".codex", "skills", "slaprf"),
				)
			case "antigravity", "agy":
				targets = append(targets, filepath.Join(home, ".gemini", "antigravity", "skills", "slaprf"))
			case "claude", "claude-code":
				targets = append(targets, filepath.Join(home, ".claude", "skills", "slaprf"))
			case "codex", "openai", "chatgpt":
				targets = append(targets, filepath.Join(home, ".codex", "skills", "slaprf"))
			default:
				fmt.Fprintf(stderr, "slaprf skill install: unknown -target %q (use all, antigravity, claude, codex, or -dir <path>)\n", *targetFlag)
				return 2
			}
		}

		for _, dir := range targets {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				fmt.Fprintf(stderr, "slaprf skill install: mkdir %s: %v\n", dir, err)
				return 1
			}
			dest := filepath.Join(dir, "SKILL.md")
			if err := os.WriteFile(dest, []byte(specs.SkillMarkdown), 0o644); err != nil {
				fmt.Fprintf(stderr, "slaprf skill install: write %s: %v\n", dest, err)
				return 1
			}
			fmt.Fprintf(stdout, "Installed SlapRF skill -> %s\n", dest)
		}
		return 0

	default:
		fmt.Fprintf(stderr, "Usage:\n  slaprf skill install [-target all|antigravity|claude|codex] [-dir <path>]\n  slaprf skill print\n")
		return 2
	}
}
