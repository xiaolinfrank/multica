package aigateway

import (
	"encoding/json"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxASRHotwords = 128

// ASRHotword is a client's temporary speech recognition hint.
type ASRHotword struct {
	Word   string `json:"word"`
	Weight int    `json:"weight"`
}

// UnmarshalJSON leaves malformed entries empty so the rest of the list can be used.
func (h *ASRHotword) UnmarshalJSON(data []byte) error {
	*h = ASRHotword{}
	var entry struct {
		Word   string          `json:"word"`
		Weight json.RawMessage `json:"weight"`
	}
	if err := json.Unmarshal(data, &entry); err != nil || entry.Word == "" {
		return nil
	}
	weight := 10
	if len(entry.Weight) > 0 {
		var err error
		weight, err = strconv.Atoi(string(entry.Weight))
		if err != nil {
			return nil
		}
	}
	*h = ASRHotword{Word: entry.Word, Weight: weight}
	return nil
}

func mergeASRHotwords(enterprise string, client []ASRHotword) string {
	words := make([]string, 0, maxASRHotwords)
	seen := make(map[string]struct{}, maxASRHotwords)
	add := func(raw string, weight int) {
		word := strings.TrimSpace(raw)
		if !validASRHotword(word) {
			return
		}
		if _, exists := seen[word]; exists {
			return
		}
		seen[word] = struct{}{}
		words = append(words, word+"|"+strconv.Itoa(weight))
	}
	for entry := range strings.SplitSeq(enterprise, ",") {
		if len(words) == maxASRHotwords {
			break
		}
		word, rawWeight, ok := strings.Cut(entry, "|")
		if !ok {
			continue
		}
		weight, err := strconv.Atoi(strings.TrimSpace(rawWeight))
		if err == nil && validASRWeight(weight) {
			add(word, weight)
		}
	}
	for _, entry := range client {
		if len(words) == maxASRHotwords {
			break
		}
		if validASRWeight(entry.Weight) {
			add(entry.Word, entry.Weight)
		}
	}
	return strings.Join(words, ",")
}

func validASRWeight(weight int) bool {
	return weight >= 1 && weight <= 11
}

func validASRHotword(word string) bool {
	if word == "" || !utf8.ValidString(word) || utf8.RuneCountInString(word) > 30 {
		return false
	}
	han := 0
	for _, r := range word {
		if unicode.IsSpace(r) || r == '|' || r == ',' {
			return false
		}
		if unicode.Is(unicode.Han, r) {
			han++
		}
	}
	return han <= 10
}
