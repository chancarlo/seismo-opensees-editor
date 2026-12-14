//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
)

// Builds for other systems are used to test the launcher (tests/test_launcher.py).

func openWindow(url string) error {
	for _, opener := range []string{"xdg-open", "open"} {
		if p, err := exec.LookPath(opener); err == nil {
			return exec.Command(p, url).Start()
		}
	}
	return errors.New("no program to open a browser found")
}

func showError(msg string) { fmt.Fprintln(os.Stderr, appName+": "+msg) }

func showInfo(msg string) { fmt.Println(msg) }
