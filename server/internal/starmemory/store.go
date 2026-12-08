package starmemory

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode"
)

const (
	DefaultProfileID   = "self"
	DefaultProfileName = "我的分身"
	DefaultPersona     = "跨 Agent 的个人共享记忆。开始实质性工作前用 memory_search 查找经验，并用 memory_read 阅读原文。遇到重要的踩坑、决策或可复用模式时，主动用 memory_write 沉淀，并用 memory_append_log 留痕。项目经验放在 projects/<name>，跨项目模式放在 expertise/<topic>，反复使用的流程和清单放在 playbook.md。不要存储秘密、凭据或私有令牌。"
)

type StoreOptions struct {
	Root, Machine, Source string
}

type Store struct {
	root, machine, source string
}

type Profile struct {
	ID      string `json:"profile_id"`
	Name    string `json:"name"`
	Persona string `json:"persona"`
	Index   string `json:"index"`
	Log     string `json:"log"`
}

func DefaultRootDir() (string, error) {
	if root := os.Getenv("STAR_MEMORY_ROOT"); root != "" {
		return root, nil
	}
	var base string
	switch runtime.GOOS {
	case "windows":
		base = os.Getenv("LOCALAPPDATA")
	case "darwin":
	default:
		base = os.Getenv("XDG_DATA_HOME")
	}
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		switch runtime.GOOS {
		case "darwin":
			base = filepath.Join(home, "Library", "Application Support")
		case "windows":
			base = filepath.Join(home, "AppData", "Local")
		default:
			base = filepath.Join(home, ".local", "share")
		}
	}
	return filepath.Join(base, "BayClaw", "star-data", "shared-memory"), nil
}

func MachineName(machine string) string {
	if machine != "" {
		return machine
	}
	if machine = os.Getenv("STAR_MEMORY_MACHINE"); machine != "" {
		return machine
	}
	if machine, err := os.Hostname(); err == nil && machine != "" {
		return machine
	}
	return "unknown"
}

func NewStore(options StoreOptions) (*Store, error) {
	root := options.Root
	if root == "" {
		var err error
		root, err = DefaultRootDir()
		if err != nil {
			return nil, err
		}
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	source := options.Source
	if source == "" {
		source = os.Getenv("STAR_MEMORY_SOURCE")
	}
	if source == "" {
		source = "unknown"
	}
	return &Store{root: root, machine: MachineName(options.Machine), source: source}, nil
}

func (s *Store) Root() string { return s.root }

var profileIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

func ValidateProfileID(id string) error {
	if !profileIDPattern.MatchString(id) || !filepath.IsLocal(id) {
		return fmt.Errorf("invalid profile ID %q", id)
	}
	return nil
}

func NormalizeConceptID(raw string) (string, error) {
	id := strings.TrimSpace(raw)
	if strings.EqualFold(path.Ext(id), ".md") {
		id = id[:len(id)-3]
	}
	for _, part := range strings.Split(id, "/") {
		if part == "" || strings.HasPrefix(part, ".") || strings.Contains(part, `\`) ||
			strings.ContainsFunc(part, unicode.IsControl) || !filepath.IsLocal(part) ||
			(runtime.GOOS == "windows" && strings.TrimRight(part, ". ") != part) {
			return "", fmt.Errorf("invalid concept ID %q", raw)
		}
	}
	if !strings.Contains(id, "/") {
		switch strings.ToLower(id) {
		case "index", "log", "profile", "agent":
			return "", fmt.Errorf("reserved concept ID %q", raw)
		}
	}
	return id, nil
}

// guard checks each existing segment, including the configured root itself.
func (s *Store) guard(target string) error {
	rel, err := filepath.Rel(s.root, target)
	if err != nil || !filepath.IsLocal(rel) {
		return fmt.Errorf("path outside memory root: %q", target)
	}
	current := s.root
	parts := []string{"."}
	if rel != "." {
		parts = append(parts, strings.Split(rel, string(filepath.Separator))...)
	}
	for i, part := range parts {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink in memory path: %q", current)
		}
		if i < len(parts)-1 && !info.IsDir() {
			return fmt.Errorf("not a directory: %q", current)
		}
	}
	return nil
}

func (s *Store) mkdir(dir string) error {
	if err := s.guard(dir); err != nil {
		return err
	}
	return os.MkdirAll(dir, 0700)
}

func (s *Store) read(file string) ([]byte, error) {
	if err := s.guard(file); err != nil {
		return nil, err
	}
	info, err := os.Lstat(file)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("not a regular file: %q", file)
	}
	return os.ReadFile(file)
}

func (s *Store) atomicWrite(file string, data []byte) error {
	if err := s.guard(file); err != nil {
		return err
	}
	info, err := os.Lstat(file)
	if err == nil && !info.Mode().IsRegular() {
		return fmt.Errorf("not a regular file: %q", file)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(file), fmt.Sprintf("%s.%d.*.tmp", filepath.Base(file), os.Getpid()))
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, writeErr := tmp.Write(data)
	var syncErr error
	if writeErr == nil {
		syncErr = tmp.Sync()
	}
	if err := errors.Join(writeErr, syncErr, tmp.Close()); err != nil {
		return err
	}
	if err := s.guard(file); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), file); err != nil {
		if runtime.GOOS != "windows" || info == nil {
			return err
		}
		if removeErr := os.Remove(file); removeErr != nil {
			return errors.Join(err, removeErr)
		}
		return os.Rename(tmp.Name(), file)
	}
	return nil
}

func (s *Store) lock(dir string) (func(), error) {
	file := filepath.Join(dir, ".lock")
	if err := s.guard(file); err != nil {
		return nil, err
	}
	info, err := os.Lstat(file)
	if err == nil && !info.Mode().IsRegular() {
		return nil, fmt.Errorf("not a regular lock file: %q", file)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	return lockFile(file)
}

func (s *Store) profilesDir() string { return filepath.Join(s.root, "profiles") }

func (s *Store) profileDir(id string) (string, error) {
	if err := ValidateProfileID(id); err != nil {
		return "", err
	}
	return filepath.Join(s.profilesDir(), id), nil
}

// The parent lock protects the lifetime of profile locks, including on Windows
// where a profile lock must be closed before its directory can be removed.
func (s *Store) withProfileLock(id string, create bool, operation func(string) error) error {
	dir, err := s.profileDir(id)
	if err != nil {
		return err
	}
	if create {
		if err := s.mkdir(s.profilesDir()); err != nil {
			return err
		}
	}
	unlockParent, err := s.lock(s.profilesDir())
	if err != nil {
		return err
	}
	defer unlockParent()
	if create {
		if err := s.mkdir(dir); err != nil {
			return err
		}
	}
	unlock, err := s.lock(dir)
	if err != nil {
		return err
	}
	defer unlock()
	return operation(dir)
}

func (s *Store) Init() error {
	return s.withProfileLock(DefaultProfileID, true, func(dir string) error {
		return s.initProfile(dir, DefaultProfileName, DefaultPersona)
	})
}

func (s *Store) initProfile(dir, name, persona string) error {
	for _, folder := range []string{"projects", "expertise"} {
		if err := s.mkdir(filepath.Join(dir, folder)); err != nil {
			return err
		}
	}
	profile, err := marshalMarkdown(map[string]any{"name": name}, persona)
	if err != nil {
		return err
	}
	for _, file := range []struct {
		name string
		data []byte
	}{
		{"PROFILE.md", profile},
		{"log.md", []byte("# Activity log\n")},
	} {
		target := filepath.Join(dir, file.name)
		if _, err := s.read(target); errors.Is(err, fs.ErrNotExist) {
			if err := s.atomicWrite(target, file.data); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
	}
	index, err := s.syncIndex(dir, false)
	if err != nil {
		return err
	}
	_, err = s.read(filepath.Join(dir, "index.md"))
	if errors.Is(err, fs.ErrNotExist) {
		return s.writeConceptMap(dir, index)
	}
	return err
}

func (s *Store) CreateProfile(id, name, persona string) (Profile, error) {
	if name == "" {
		name = id
	}
	if id == DefaultProfileID {
		if name == id {
			name = DefaultProfileName
		}
		if persona == "" {
			persona = DefaultPersona
		}
	}
	var profile Profile
	err := s.withProfileLock(id, true, func(dir string) error {
		if err := s.initProfile(dir, name, persona); err != nil {
			return err
		}
		var err error
		profile, err = s.OpenProfile(id)
		return err
	})
	return profile, err
}

func (s *Store) DeleteProfile(id string) error {
	dir, err := s.profileDir(id)
	if err != nil {
		return err
	}
	unlockParent, err := s.lock(s.profilesDir())
	if err != nil {
		return err
	}
	defer unlockParent()
	unlock, err := s.lock(dir)
	if err != nil {
		return err
	}
	return s.removeProfile(dir, unlock)
}

func (s *Store) removeProfile(dir string, unlock func()) error {
	err := func() error {
		defer unlock()
		return filepath.WalkDir(dir, func(file string, entry fs.DirEntry, err error) error {
			if err == nil && entry.Type()&os.ModeSymlink != 0 {
				return fmt.Errorf("symlink in memory path: %q", file)
			}
			return err
		})
	}()
	if err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

func (s *Store) profileIDs() ([]string, error) {
	dir := s.profilesDir()
	if err := s.guard(dir); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(entries))
	for _, entry := range entries {
		if ValidateProfileID(entry.Name()) != nil {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("symlink in memory path: %q", filepath.Join(dir, entry.Name()))
		}
		if entry.IsDir() {
			ids = append(ids, entry.Name())
		}
	}
	return ids, nil
}

func (s *Store) ListProfiles() ([]Profile, error) {
	ids, err := s.profileIDs()
	if err != nil {
		return nil, err
	}
	profiles := make([]Profile, 0, len(ids))
	for _, id := range ids {
		profile, err := s.OpenProfile(id)
		if err != nil {
			return nil, err
		}
		profiles = append(profiles, profile)
	}
	return profiles, nil
}

func (s *Store) OpenProfile(id string) (Profile, error) {
	dir, err := s.profileDir(id)
	if err != nil {
		return Profile{}, err
	}
	data, err := s.read(filepath.Join(dir, "PROFILE.md"))
	if err != nil {
		return Profile{}, err
	}
	var metadata struct{ Name string }
	persona, err := parseMarkdown(data, &metadata)
	if err != nil {
		return Profile{}, err
	}
	if metadata.Name == "" {
		metadata.Name = id
	}
	index, err := s.read(filepath.Join(dir, "index.md"))
	if err != nil {
		return Profile{}, err
	}
	log, err := s.read(filepath.Join(dir, "log.md"))
	if err != nil {
		return Profile{}, err
	}
	return Profile{ID: id, Name: metadata.Name, Persona: persona, Index: string(index), Log: string(log)}, nil
}

func (s *Store) AppendLog(profileID, action, detail string) error {
	if strings.TrimSpace(action) == "" || strings.TrimSpace(detail) == "" {
		return errors.New("action and detail are required")
	}
	return s.withProfileLock(profileID, false, func(dir string) error {
		file := filepath.Join(dir, "log.md")
		data, err := s.read(file)
		if err != nil {
			return err
		}
		log := strings.TrimRight(string(data), "\r\n") + "\n"
		day := "## " + time.Now().Format(time.DateOnly)
		entry := fmt.Sprintf("- **%s**: %s (source: %s, machine: %s)\n", singleLine(action), singleLine(detail), singleLine(s.source), singleLine(s.machine))
		lines := strings.SplitAfter(log, "\n")
		for i, line := range lines {
			if strings.TrimRight(line, "\r\n") != day {
				continue
			}
			end := i + 1
			for end < len(lines) && !strings.HasPrefix(lines[end], "## ") {
				end++
			}
			return s.atomicWrite(file, []byte(strings.TrimRight(strings.Join(lines[:end], ""), "\r\n")+"\n"+entry+"\n"+strings.Join(lines[end:], "")))
		}
		return s.atomicWrite(file, []byte(log+"\n"+day+"\n"+entry))
	})
}

func singleLine(value string) string {
	return strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(value)
}
