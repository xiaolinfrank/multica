package aigateway

import (
	"container/list"
	"crypto/sha256"
	"strconv"
	"sync"
)

const (
	ttsCacheMaxEntries = 256
	ttsCacheMaxBytes   = 16 << 20
)

// ttsAudioCache keeps recently synthesized clips in memory. Clients replay the
// same short phrases (status cues, fixed greetings) for every user, so sharing
// the audio across users avoids paying the provider once per user.
type ttsAudioCache struct {
	mu         sync.Mutex
	order      *list.List
	entries    map[[32]byte]*list.Element
	bytes      int
	maxEntries int
	maxBytes   int
}

type ttsCacheEntry struct {
	key   [32]byte
	audio []byte
}

func newTTSAudioCache(maxEntries, maxBytes int) *ttsAudioCache {
	return &ttsAudioCache{
		order:      list.New(),
		entries:    make(map[[32]byte]*list.Element),
		maxEntries: maxEntries,
		maxBytes:   maxBytes,
	}
}

func ttsCacheKey(voice string, sampleRate int, speed float64, text string) [32]byte {
	return sha256.Sum256([]byte(voice + "\x00" + strconv.Itoa(sampleRate) + "\x00" +
		strconv.FormatFloat(speed, 'f', -1, 64) + "\x00" + text))
}

func (c *ttsAudioCache) get(key [32]byte) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	element, ok := c.entries[key]
	if !ok {
		return nil, false
	}
	c.order.MoveToFront(element)
	return element.Value.(*ttsCacheEntry).audio, true
}

func (c *ttsAudioCache) put(key [32]byte, audio []byte) {
	if len(audio) == 0 || len(audio) > c.maxBytes {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if element, ok := c.entries[key]; ok {
		c.bytes -= len(element.Value.(*ttsCacheEntry).audio)
		element.Value.(*ttsCacheEntry).audio = audio
		c.bytes += len(audio)
		c.order.MoveToFront(element)
	} else {
		c.entries[key] = c.order.PushFront(&ttsCacheEntry{key: key, audio: audio})
		c.bytes += len(audio)
	}
	for c.order.Len() > c.maxEntries || c.bytes > c.maxBytes {
		oldest := c.order.Back()
		entry := oldest.Value.(*ttsCacheEntry)
		c.order.Remove(oldest)
		delete(c.entries, entry.key)
		c.bytes -= len(entry.audio)
	}
}

// CachedSpeech returns previously synthesized audio for the same request.
func (s *Service) CachedSpeech(text, voice string, speed float64) ([]byte, bool) {
	if s.ttsCache == nil {
		return nil, false
	}
	return s.ttsCache.get(ttsCacheKey(voice, s.Config.TTS.SampleRate, speed, text))
}

func (s *Service) storeSpeech(text, voice string, speed float64, audio []byte) {
	if s.ttsCache == nil {
		return
	}
	s.ttsCache.put(ttsCacheKey(voice, s.Config.TTS.SampleRate, speed, text), audio)
}
