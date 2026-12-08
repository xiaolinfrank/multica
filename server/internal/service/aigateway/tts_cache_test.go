package aigateway

import (
	"bytes"
	"testing"
)

func TestTTSAudioCacheEvictsLeastRecentlyUsed(t *testing.T) {
	cache := newTTSAudioCache(2, 10)
	a, b, c := ttsCacheKey("1", 24000, 0, "a"), ttsCacheKey("1", 24000, 0, "b"), ttsCacheKey("1", 24000, 0, "c")
	cache.put(a, []byte("aaa"))
	cache.put(b, []byte("bbb"))
	if _, ok := cache.get(a); !ok {
		t.Fatal("a missing")
	}
	cache.put(c, []byte("ccc"))
	if _, ok := cache.get(b); ok {
		t.Fatal("b should be evicted by entry limit")
	}
	cache.put(b, []byte("bbbbbbb"))
	if _, ok := cache.get(a); ok {
		t.Fatal("a should be evicted by byte limit")
	}
	if got, ok := cache.get(b); !ok || !bytes.Equal(got, []byte("bbbbbbb")) {
		t.Fatal("b missing after re-insert")
	}
	cache.put(a, bytes.Repeat([]byte("x"), 11))
	if _, ok := cache.get(a); ok {
		t.Fatal("clips larger than the byte limit must not be cached")
	}
}

func TestTTSCacheKeySeparatesVoiceRateAndSpeed(t *testing.T) {
	base := ttsCacheKey("403010", 24000, 0, "你好")
	for _, other := range [][32]byte{
		ttsCacheKey("403011", 24000, 0, "你好"),
		ttsCacheKey("403010", 16000, 0, "你好"),
		ttsCacheKey("403010", 24000, 1, "你好"),
		ttsCacheKey("403010", 24000, 0, "你好。"),
	} {
		if other == base {
			t.Fatal("cache keys collided")
		}
	}
}
