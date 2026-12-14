package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"slaprf/internal/applog"
	"slaprf/internal/mcp"
	"slaprf/internal/portable"
	"slaprf/internal/storage"
)

func runMCPSubcommand(args []string) int {
	fs := flag.NewFlagSet("slaprf mcp", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	urlFlag := fs.String("url", "http://127.0.0.1:8090", "Live SlapRF server base URL to bridge to when running")
	standaloneFlag := fs.Bool("standalone", false, "Force an isolated in-process headless MCP server instead of bridging to a running server")
	dbFlag := fs.String("db", "", "Path to bbolt database when running standalone (default: slaprf.db next to executable)")
	logFlag := fs.String("log", "", "Path to rolling diagnostic log file when running standalone")
	logLevelFlag := fs.String("log-level", "", "Diagnostic log level when running standalone (trace, debug, info, warn, error)")
	authFlag := fs.String("auth", "", "Optional HTTP Basic Auth credentials ('user:pass') for bridging to a password-protected server (or set SLAPRF_MCP_AUTH)")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	urlExplicit := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "url" {
			urlExplicit = true
		}
	})

	basicAuth := strings.TrimSpace(*authFlag)
	if basicAuth == "" {
		basicAuth = strings.TrimSpace(os.Getenv("SLAPRF_MCP_AUTH"))
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	targetURL := strings.TrimRight(strings.TrimSpace(*urlFlag), "/")
	if !*standaloneFlag && (urlExplicit || mcp.ProbeLiveServer(ctx, targetURL, basicAuth)) {
		if err := mcp.BridgeStdioToHTTP(ctx, targetURL, basicAuth, os.Stdin, os.Stdout); err != nil && ctx.Err() == nil {
			fmt.Fprintf(os.Stderr, "slaprf mcp bridge error: %v\n", err)
			return 1
		}
		return 0
	}

	// Headless standalone mode: never write logs to os.Stdout (reserved strictly for JSON-RPC frames).
	dbPath := strings.TrimSpace(*dbFlag)
	if dbPath == "" {
		dbPath = storage.ResolveDefaultDBPath()
	}
	logPath := applog.ResolveDefaultLogPath(dbPath, *logFlag)
	appLogger := applog.New(applog.Options{
		FilePath: logPath,
	})
	defer appLogger.Close()

	pSrv := portable.NewServer(portable.Config{
		Version:  version,
		DBPath:   dbPath,
		LogPath:  logPath,
		LogLevel: *logLevelFlag,
		AppLog:   appLogger,
		Log:      appLogger.StdLogger(),
	})
	defer pSrv.Close()

	if err := pSrv.MCPServer().ServeStdio(ctx, os.Stdin, os.Stdout); err != nil && ctx.Err() == nil {
		fmt.Fprintf(os.Stderr, "slaprf mcp stdio error: %v\n", err)
		return 1
	}
	return 0
}
