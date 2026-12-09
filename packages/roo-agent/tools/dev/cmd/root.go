package cmd

import (
	"fmt"
	"os"

	"roo-dev/proc"

	"github.com/spf13/cobra"
)

var rootCmd = &cobra.Command{
	Use:   "roo-dev",
	Short: "Roo development & testing CLI",
	Long: proc.BoldColor.Sprint("roo-dev") + proc.DimColor.Sprint(" — development & testing CLI for Roo") + `

Manages browser, server, and extension processes for local development and testing.`,
	CompletionOptions: cobra.CompletionOptions{DisableDefaultCmd: true},
	SilenceUsage:      true,
	SilenceErrors:     true,
}

func Execute() {
	if err := rootCmd.Execute(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
