package lang

import "strings"

// GermanArticlePrompt uses the written article or explicit metadata, never a guess at gender.
func GermanArticlePrompt(term, article, partOfSpeech string) (answer, noun string) {
	// Terms listing multiple forms are safer as full answers than as an article quiz.
	if strings.ContainsAny(term, ",;/\r\n") {
		return "", ""
	}
	words := strings.Fields(term)
	if len(words) == 0 {
		return "", ""
	}
	article = strings.ToLower(strings.TrimSpace(article))
	isNoun := strings.EqualFold(strings.TrimSpace(partOfSpeech), "noun")
	if first := strings.ToLower(words[0]); isGermanArticle(first) {
		if len(words) > 1 && (startsWithUppercase(words[1]) || (isNoun && article == first)) {
			return first, strings.Join(words[1:], " ")
		}
	} else if isGermanArticle(article) {
		return article, strings.TrimSpace(term)
	}
	return "", ""
}

// PrimaryChoice is the first non-empty answer variant displayed as a fixed choice.
func PrimaryChoice(expected string) string {
	for _, variant := range strings.Split(expected, ";") {
		if answer := strings.TrimSpace(variant); answer != "" {
			return answer
		}
	}
	return ""
}

// MatchChoice compares a fixed choice, not a free-form typed answer.
func MatchChoice(selected, correct string) AnswerResult {
	if selected == correct {
		return exactResult()
	}
	return AnswerResult{Match: MatchWrong, SuggestedRating: RatingAgain}
}
