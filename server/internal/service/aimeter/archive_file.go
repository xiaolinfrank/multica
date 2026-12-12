package aimeter

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"os"
	"path/filepath"
)

const (
	archiveMaxLine = 1 << 20
	archiveMaxSize = 1 << 30
)

var errArchiveFile = errors.New("invalid or unreadable metering archive file")

func archiveDirectory(dir string, create bool) error {
	if dir == "" {
		return errors.New("metering archive directory is required")
	}
	if create {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return errors.New("could not create metering archive directory")
		}
	}
	info, err := os.Lstat(filepath.Clean(dir))
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
		return errors.New("metering archive directory must have mode 0700")
	}
	return nil
}

func archivePath(dir string, stats ArchiveStats) string {
	return filepath.Join(dir, stats.Day+"-"+stats.Digest+".json.gz")
}

func archiveHeader(day string) []byte {
	return []byte(`{"version":1,"day":"` + day + "\"}\n")
}

type archiveHash struct {
	hash.Hash
	size int
}

func newArchiveHash() archiveHash { return archiveHash{Hash: sha256.New()} }

func (h *archiveHash) add(line []byte) error {
	if len(line) >= archiveMaxLine || len(line) > archiveMaxSize-h.size {
		return errors.New("metering archive size limit exceeded")
	}
	h.size += len(line)
	_, _ = h.Write(line)
	return nil
}

func (h *archiveHash) digest() string { return hex.EncodeToString(h.Sum(nil)) }

type archiveOutput struct {
	file *os.File
	gzip *gzip.Writer
	name string
}

func archiveCreate(dir string) (*archiveOutput, error) {
	file, err := os.CreateTemp(dir, ".metering-*.tmp")
	if err != nil {
		return nil, errors.New("could not create metering archive temporary file")
	}
	return &archiveOutput{file: file, gzip: gzip.NewWriter(file), name: file.Name()}, nil
}

func (out *archiveOutput) remove() {
	_ = out.file.Close()
	_ = os.Remove(out.name)
}

func (out *archiveOutput) finish() error {
	if out.gzip.Close() != nil || out.file.Sync() != nil || out.file.Close() != nil {
		return errors.New("could not sync metering archive temporary file")
	}
	return nil
}

func (out *archiveOutput) publish(dir string, stats ArchiveStats) error {
	// Hard linking publishes the synced file atomically without replacing an
	// existing archive, even if another exporter published it first.
	path := archivePath(dir, stats)
	if err := os.Link(out.name, path); err != nil {
		if !errors.Is(err, os.ErrExist) {
			return errors.New("could not publish metering archive")
		}
		if err := archiveVerify(path, stats); err != nil {
			return err
		}
	}
	return archiveSyncDirectory(dir)
}

func archiveSyncDirectory(dir string) error {
	parent, err := os.Open(dir)
	if err != nil {
		return errors.New("could not open metering archive directory")
	}
	defer parent.Close()
	if err := parent.Sync(); err != nil {
		return errors.New("could not sync metering archive directory")
	}
	return nil
}

type archiveInput struct {
	file       *os.File
	gzip       *gzip.Reader
	compressed *bufio.Reader
	lines      *bufio.Reader
	hash       archiveHash
	counts     ArchiveCounts
	want       ArchiveStats
	lastKind   int
}

func archiveOpen(path string, want ArchiveStats) (*archiveInput, error) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		return nil, errArchiveFile
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, errArchiveFile
	}
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) || opened.Mode().Perm() != 0o600 {
		_ = file.Close()
		return nil, errArchiveFile
	}
	in := &archiveInput{file: file, compressed: bufio.NewReader(file), hash: newArchiveHash(), want: want}
	in.gzip, err = gzip.NewReader(in.compressed)
	if err != nil {
		_ = file.Close()
		return nil, errArchiveFile
	}
	in.gzip.Multistream(false)
	in.lines = bufio.NewReaderSize(in.gzip, archiveMaxLine)
	line, err := in.lines.ReadSlice('\n')
	if err != nil || !bytes.Equal(line, archiveHeader(want.Day)) || in.hash.add(line) != nil {
		in.close()
		return nil, errArchiveFile
	}
	return in, nil
}

func (in *archiveInput) close() {
	_ = in.gzip.Close()
	_ = in.file.Close()
}

// next verifies the canonical stream, including the gzip trailer and absence
// of extra members. EOF is returned only after the full digest matches.
func (in *archiveInput) next() (int, json.RawMessage, error) {
	line, err := in.lines.ReadSlice('\n')
	if err == io.EOF && len(line) == 0 {
		if _, err := in.compressed.Peek(1); err != io.EOF || in.counts != in.want.Counts || in.hash.digest() != in.want.Digest {
			return 0, nil, errArchiveFile
		}
		return 0, nil, io.EOF
	}
	if err != nil || len(line) < 7 || line[0] != '[' || line[2] != ',' || line[3] != '{' || line[len(line)-2] != ']' {
		return 0, nil, errArchiveFile
	}
	kind := int(line[1]) - '0'
	row := json.RawMessage(line[3 : len(line)-2])
	if kind < in.lastKind || kind >= len(archiveTables) || !json.Valid(row) || in.hash.add(line) != nil {
		return 0, nil, errArchiveFile
	}
	in.lastKind = kind
	in.counts.add(kind)
	return kind, row, nil
}

func archiveVerify(path string, stats ArchiveStats) error {
	in, err := archiveOpen(path, stats)
	if err != nil {
		return err
	}
	defer in.close()
	for {
		_, _, err := in.next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
