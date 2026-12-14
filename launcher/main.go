// SeismoView portable launcher.
//
// One program file holding the browser-only viewer (seismoview/web, copied
// into web/ by tools/build_exe.py and embedded at build time). It serves that
// page on 127.0.0.1 only and opens it in an app window. A model named on the
// command line (or dragged onto the program) is opened read-only and sent
// only to that local page; it is parsed inside the page. Nothing is written
// to disk.
//
// One running copy serves every window: a second start hands its files to the
// running copy and opens a window for each. The program ends a few seconds
// after its last window closes (each page keeps /api/live open).
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed web
var embedded embed.FS

// set by tools/build_exe.py
var version = "dev"

const (
	appName = "SeismoView"
	// A fixed port keeps the page's origin the same between runs, so what the
	// page keeps in the browser (edited levels, member type prefixes) stays.
	defaultPort = 47830
	portTries   = 10
	openHeader  = "X-SeismoView" // a page on another site cannot send it without a CORS preflight
)

var contentTypes = map[string]string{
	".html": "text/html; charset=utf-8",
	".js":   "text/javascript; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".txt":  "text/plain; charset=utf-8",
}

type server struct {
	port     int
	token    string
	web      fs.FS
	index    []byte
	idleExit time.Duration

	mu    sync.Mutex
	files []string // models handed to the pages; id = index + 1
	live  int      // open /api/live streams (one per page)
	seen  bool
	idle  *time.Timer
	quit  chan struct{}
	once  sync.Once
}

func main() {
	port := flag.Int("port", defaultPort, "first port to try on 127.0.0.1")
	noBrowser := flag.Bool("no-browser", false, "print the page addresses instead of opening windows")
	idleExit := flag.Duration("idle-exit", 5*time.Second, "end this long after the last window closed")
	firstWait := flag.Duration("first-wait", 2*time.Minute, "end if no window connects within this time")
	showVersion := flag.Bool("version", false, "show the version and end")
	// The Windows program has no console: usage and errors go to a message box.
	var usage strings.Builder
	flag.CommandLine.SetOutput(&usage)
	flag.Usage = func() {
		fmt.Fprintf(&usage, "%s %s: read-only viewer for SeismoStruct .spf and .xml models.\n\n"+
			"Usage: SeismoView [options] [model.spf | model.xml | model.zip ...]\n\n", appName, version)
		flag.PrintDefaults()
		showInfo(usage.String())
	}
	flag.Parse()
	if *showVersion {
		showInfo(appName + " " + version)
		return
	}

	var files []string
	for _, a := range flag.Args() {
		p, err := modelPath(a)
		if err != nil {
			fail(err.Error())
		}
		files = append(files, p)
	}

	for p := *port; p < *port+portTries; p++ {
		if running(p) {
			urls, err := handOver(p, files)
			if err != nil {
				fail("Could not pass the file to the running " + appName + ": " + err.Error())
			}
			show(urls, *noBrowser)
			return
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err != nil {
			continue // taken by another program
		}
		serve(ln, p, files, *noBrowser, *idleExit, *firstWait)
		return
	}
	fail(fmt.Sprintf("Ports %d to %d on this computer are all taken by other programs.", *port, *port+portTries-1))
}

func modelPath(arg string) (string, error) {
	p, err := filepath.Abs(arg)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(p)
	if err != nil {
		return "", fmt.Errorf("Cannot open %s: %v", arg, err)
	}
	if !st.Mode().IsRegular() {
		return "", fmt.Errorf("%s is not a file", arg)
	}
	return p, nil
}

func fail(msg string) {
	showError(msg)
	os.Exit(1)
}

func show(urls []string, noBrowser bool) {
	for _, u := range urls {
		if noBrowser {
			fmt.Println("open", u)
			continue
		}
		if err := openWindow(u); err != nil {
			showError("Could not open a browser window. Open this address in your browser:\n" + u)
		}
	}
}

// ------------------------------------------------------------------ another copy running?

var client = &http.Client{Timeout: 3 * time.Second}

func running(port int) bool {
	r, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/hello", port))
	if err != nil {
		return false
	}
	defer r.Body.Close()
	var h struct{ App string }
	return r.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&h) == nil && h.App == appName
}

func handOver(port int, files []string) ([]string, error) {
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	if len(files) == 0 {
		return []string{base + "/"}, nil
	}
	var urls []string
	for _, f := range files {
		body, _ := json.Marshal(map[string]string{"path": f})
		req, _ := http.NewRequest(http.MethodPost, base+"/api/open", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(openHeader, "open")
		r, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		var res struct{ URL, Error string }
		err = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&res)
		r.Body.Close()
		if err != nil || r.StatusCode != http.StatusOK || !strings.HasPrefix(res.URL, "/") {
			return nil, fmt.Errorf("%s (%s)", res.Error, r.Status)
		}
		urls = append(urls, base+res.URL)
	}
	return urls, nil
}

// ------------------------------------------------------------------ server

func serve(ln net.Listener, port int, files []string, noBrowser bool, idleExit, firstWait time.Duration) {
	web, err := fs.Sub(embedded, "web")
	if err != nil {
		fail(err.Error())
	}
	index, err := fs.ReadFile(web, "index.html")
	if err != nil {
		fail("This program was built without its page (run tools/build_exe.py).")
	}
	tok := make([]byte, 16)
	if _, err := rand.Read(tok); err != nil {
		fail(err.Error())
	}
	s := &server{port: port, token: hex.EncodeToString(tok), web: web, index: index,
		idleExit: idleExit, quit: make(chan struct{})}
	urls := []string{}
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	for _, f := range files {
		urls = append(urls, fmt.Sprintf("%s/?f=%d", base, s.add(f)))
	}
	if len(urls) == 0 {
		urls = append(urls, base+"/")
	}
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			fail(err.Error())
		}
	}()
	time.AfterFunc(firstWait, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if !s.seen {
			s.stop()
		}
	})
	show(urls, noBrowser)
	<-s.quit
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}

func (s *server) add(p string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.files = append(s.files, p)
	return len(s.files)
}

func (s *server) file(id int) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id < 1 || id > len(s.files) {
		return "", false
	}
	return s.files[id-1], true
}

// stop ends the program (called with s.mu held).
func (s *server) stop() { s.once.Do(func() { close(s.quit) }) }

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Only this computer's pages at this address: refuses DNS rebinding.
	if r.Host != fmt.Sprintf("127.0.0.1:%d", s.port) && r.Host != fmt.Sprintf("localhost:%d", s.port) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	switch p := r.URL.Path; {
	case p == "/api/hello":
		writeJSON(w, http.StatusOK, map[string]string{"app": appName, "version": version})
	case p == "/api/live":
		s.liveStream(w, r)
	case p == "/api/open":
		s.openFile(w, r)
	case strings.HasPrefix(p, "/api/file/"):
		s.sendFile(w, r)
	case p == "/" || p == "/index.html":
		s.page(w, r)
	default:
		s.static(w, r)
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// The viewer page, told where to find the model of ?f=<id> and the live stream.
func (s *server) page(w http.ResponseWriter, r *http.Request) {
	cfg := map[string]any{"live": "/api/live", "version": version}
	if id, err := strconv.Atoi(r.URL.Query().Get("f")); err == nil {
		if p, ok := s.file(id); ok {
			cfg["open"] = map[string]string{"url": fmt.Sprintf("/api/file/%d?t=%s", id, s.token), "name": filepath.Base(p)}
		}
	}
	js, _ := json.Marshal(cfg) // escapes < > & so it cannot end the script element
	tag := []byte("<script>window.SEISMOVIEW_EXE = " + string(js) + ";</script>\n</head>")
	w.Header().Set("Content-Type", contentTypes[".html"])
	_, _ = w.Write(bytes.Replace(s.index, []byte("</head>"), tag, 1))
}

func (s *server) static(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	ct, ok := contentTypes[path.Ext(name)]
	data, err := fs.ReadFile(s.web, name)
	if !ok || err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", ct)
	_, _ = w.Write(data)
}

// A model handed to the pages, read-only, for pages that know this run's token.
func (s *server) sendFile(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/api/file/"))
	p, ok := s.file(id)
	if err != nil || !ok || subtle.ConstantTimeCompare([]byte(r.URL.Query().Get("t")), []byte(s.token)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	f, err := os.Open(p) // read-only
	if err != nil {
		http.Error(w, "Cannot open "+filepath.Base(p)+": "+err.Error(), http.StatusNotFound)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, filepath.Base(p), st.ModTime(), f)
}

// A second start of the program hands its files over here.
func (s *server) openFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.Header.Get(openHeader) != "open" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden"})
		return
	}
	var req struct{ Path string }
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	p, err := modelPath(req.Path)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"url": fmt.Sprintf("/?f=%d", s.add(p))})
}

// Each open page holds this stream; the program ends when none is left.
func (s *server) liveStream(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming not supported", http.StatusInternalServerError)
		return
	}
	s.mu.Lock()
	s.live++
	s.seen = true
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.live--
		if s.live == 0 {
			s.idle = time.AfterFunc(s.idleExit, func() {
				s.mu.Lock()
				defer s.mu.Unlock()
				if s.live == 0 {
					s.stop()
				}
			})
		}
	}()
	w.Header().Set("Content-Type", "text/event-stream")
	_, _ = io.WriteString(w, "retry: 1000\n\n")
	fl.Flush()
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.quit:
			return
		case <-tick.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			fl.Flush()
		}
	}
}
