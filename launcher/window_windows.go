//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

// openWindow shows the page in an app window (Edge, else Chrome: no address
// bar or tabs), or else in the default browser.
func openWindow(url string) error {
	for _, exe := range appBrowsers() {
		if st, err := os.Stat(exe); err != nil || st.IsDir() {
			continue
		}
		cmd := exec.Command(exe, "--app="+url)
		if err := cmd.Start(); err == nil {
			_ = cmd.Process.Release()
			return nil
		}
	}
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func appBrowsers() []string {
	var out []string
	for _, rel := range []string{`Microsoft\Edge\Application\msedge.exe`, `Google\Chrome\Application\chrome.exe`} {
		for _, env := range []string{"ProgramFiles(x86)", "ProgramFiles", "LocalAppData"} {
			if dir := os.Getenv(env); dir != "" {
				out = append(out, filepath.Join(dir, rel))
			}
		}
	}
	return out
}

var messageBox = syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")

// The program has no console window: messages go to a message box.
func showError(msg string) { box(msg, 0x10) } // MB_ICONERROR
func showInfo(msg string)  { box(msg, 0x40) } // MB_ICONINFORMATION

func box(msg string, icon uintptr) {
	text, _ := syscall.UTF16PtrFromString(msg)
	title, _ := syscall.UTF16PtrFromString(appName)
	_, _, _ = messageBox.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), icon)
}
