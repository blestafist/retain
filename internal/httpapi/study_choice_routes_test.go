package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pestit/retain/internal/srs"
	"github.com/pestit/retain/internal/study"
)

func TestStudyChoiceOptionsUseOwnedNewCardSameDeckAndDirection(t *testing.T) {
	f := newStudyRoutesFixture(t)
	ctx := context.Background()
	if _, err := f.database.SQL.ExecContext(ctx, `
		UPDATE decks SET lang_target = 'de', lang_native = 'pl' WHERE id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.ExecContext(ctx, `
		UPDATE notes SET term = 'Hund', translation = 'pies; psi', alternatives = '["kundel"]'
		WHERE deck_id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	addStudyChoiceNote(t, f, f.ownerDeckID, "die Katze", "kot", `["kotek"]`, "forward")
	addStudyChoiceNote(t, f, f.ownerDeckID, "der Hund 2", "pies", `[]`, "forward")
	addStudyChoiceNote(t, f, f.ownerDeckID, "der Hund 3", "kundel", `[]`, "forward")
	addStudyChoiceNote(t, f, f.ownerDeckID, "der Vogel", "ptak", `[]`, "forward")
	addStudyChoiceNote(t, f, f.ownerDeckID, "der Bär", "kot", `[]`, "forward")
	addStudyChoiceNote(t, f, f.ownerDeckID, "wrong reverse candidate", "not used", `[]`, "reverse")
	outsideDeckID := studyRoutesCreateCard(t, f.database, f.ownerID, "Separate deck", "outside term", srs.New, f.now)
	addStudyChoiceNote(t, f, outsideDeckID, "outside word", "outside deck", `[]`, "forward")

	childResult, err := f.database.SQL.ExecContext(ctx,
		`INSERT INTO decks(owner_id, parent_id, name) VALUES (?, ?, 'Child deck')`, f.ownerID, f.ownerDeckID)
	if err != nil {
		t.Fatal(err)
	}
	childDeckID, err := childResult.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	addStudyChoiceNote(t, f, childDeckID, "child word", "child only", `[]`, "forward")

	response := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options",
		`{"card_id":`+strconv.FormatInt(f.cardID, 10)+`}`, f.ownerCookie)
	if response.Code != http.StatusOK {
		t.Fatalf("choice options response = %d/%s, want 200", response.Code, response.Body)
	}
	var result struct {
		Choices []string `json:"choices"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatalf("decode choice options: %v", err)
	}
	if len(result.Choices) != 4 {
		t.Fatalf("got %d choices %q, want exactly 4", len(result.Choices), result.Choices)
	}
	set := make(map[string]bool, len(result.Choices))
	for _, choice := range result.Choices {
		if set[choice] {
			t.Fatalf("duplicate choice %q in %q", choice, result.Choices)
		}
		set[choice] = true
	}
	if !set["pies"] {
		t.Fatalf("correct answer missing from choices %q", result.Choices)
	}
	for _, excluded := range []string{"psi", "kundel", "child only", "wrong reverse candidate", "not used"} {
		if set[excluded] {
			t.Errorf("choice %q must be excluded from %q", excluded, result.Choices)
		}
	}
	for _, distractor := range []string{"kot", "ptak"} {
		if !set[distractor] {
			t.Errorf("same-deck forward distractor %q missing from %q", distractor, result.Choices)
		}
	}
	if set["outside deck"] {
		t.Errorf("unrelated deck answer leaked into choices %q", result.Choices)
	}

	foreignCard := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options",
		`{"card_id":`+strconv.FormatInt(f.otherCardID, 10)+`}`, f.ownerCookie)
	if foreignCard.Code != http.StatusNotFound {
		t.Errorf("foreign card choice options response = %d/%s, want 404", foreignCard.Code, foreignCard.Body)
	}
	ownerFromOther := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options",
		`{"card_id":`+strconv.FormatInt(f.cardID, 10)+`}`, f.otherCookie)
	if ownerFromOther.Code != http.StatusNotFound {
		t.Errorf("cross-user choice options response = %d/%s, want 404", ownerFromOther.Code, ownerFromOther.Body)
	}
	forged := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options",
		`{"card_id":`+strconv.FormatInt(f.cardID, 10)+`,"answer":"forged"}`, f.ownerCookie)
	if forged.Code != http.StatusBadRequest {
		t.Errorf("choice options accepted extra answer field: %d/%s", forged.Code, forged.Body)
	}
}

func TestStudyChoiceOptionsAllowReviewCardsWithOneDistractor(t *testing.T) {
	f := newStudyRoutesFixture(t)
	if _, err := f.database.SQL.Exec(`UPDATE decks SET lang_target = 'de', lang_native = 'pl' WHERE id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.Exec(`UPDATE cards SET state = ?, suspended = 1 WHERE id = ?`, srs.Review, f.cardID); err != nil {
		t.Fatal(err)
	}
	body := `{"card_id":` + strconv.FormatInt(f.cardID, 10) + `}`
	suspended := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options", body, f.ownerCookie)
	if suspended.Code != http.StatusConflict || !strings.Contains(suspended.Body.String(), `"code":"choice_unavailable"`) {
		t.Fatalf("suspended response = %d/%s, want generic 409", suspended.Code, suspended.Body)
	}
	_, err := f.database.SQL.Exec(`UPDATE cards SET suspended = 0 WHERE id = ?`, f.cardID)
	if err != nil {
		t.Fatal(err)
	}
	tooFew := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options", body, f.ownerCookie)
	if tooFew.Code != http.StatusConflict || !strings.Contains(tooFew.Body.String(), `"code":"choice_unavailable"`) {
		t.Fatalf("too-few distractors response = %d/%s, want generic 409", tooFew.Code, tooFew.Body)
	}
	if strings.Contains(tooFew.Body.String(), "translation") {
		t.Fatalf("unavailable response leaked card answer: %s", tooFew.Body)
	}
	addStudyChoiceNote(t, f, f.ownerDeckID, "anderes Wort", "different answer", `[]`, "forward")
	available := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options", body, f.ownerCookie)
	var result study.ChoiceOptions
	if available.Code != http.StatusOK || json.Unmarshal(available.Body.Bytes(), &result) != nil || len(result.Choices) != 2 || result.ArticlePrompt != "" {
		t.Fatalf("review card with one distractor = %d/%s, want two choices", available.Code, available.Body)
	}
}

func TestStudyChoiceOptionsStopAfterThreeDistinctDistractors(t *testing.T) {
	f := newStudyRoutesFixture(t)
	if _, err := f.database.SQL.Exec(`
		UPDATE decks SET lang_target = 'de', lang_native = 'pl' WHERE id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.Exec(`
		UPDATE notes SET translation = 'richtig' WHERE deck_id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	addStudyChoiceNote(t, f, f.ownerDeckID, "distractor terms", "first; second", `["third", "unvisited", "   "]`, "forward")

	response := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options",
		`{"card_id":`+strconv.FormatInt(f.cardID, 10)+`}`, f.ownerCookie)
	if response.Code != http.StatusOK {
		t.Fatalf("choice options response = %d/%s, want 200; alternatives must not be scanned after three distractors", response.Code, response.Body)
	}
	var result struct {
		Choices []string `json:"choices"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	set := make(map[string]bool, len(result.Choices))
	for _, choice := range result.Choices {
		set[choice] = true
	}
	if len(result.Choices) != 4 || !set["richtig"] || !set["first"] || !set["second"] || !set["third"] {
		t.Fatalf("choices = %q, want correct answer and first three distinct distractors", result.Choices)
	}
	if set["unvisited"] {
		t.Errorf("scanned candidate after reaching three distractors: %q", result.Choices)
	}
}

func TestStudyChoiceOptionsPageUntilThreeDistinctDistractors(t *testing.T) {
	f := newStudyRoutesFixture(t)
	if _, err := f.database.SQL.Exec(`
		UPDATE decks SET lang_target = 'de', lang_native = 'pl' WHERE id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.Exec(`
		UPDATE notes SET translation = 'richtig' WHERE deck_id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 260; i++ {
		addStudyChoiceNote(t, f, f.ownerDeckID, "filler term "+strconv.Itoa(i), "richtig", `[]`, "forward")
	}
	for i, answer := range []string{"late option one", "late option two", "late option three"} {
		addStudyChoiceNote(t, f, f.ownerDeckID, "late term "+strconv.Itoa(i), answer, `[]`, "forward")
	}

	response := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options",
		`{"card_id":`+strconv.FormatInt(f.cardID, 10)+`}`, f.ownerCookie)
	if response.Code != http.StatusOK {
		t.Fatalf("choice options response = %d/%s, want 200 after scanning multiple pages", response.Code, response.Body)
	}
	var result struct {
		Choices []string `json:"choices"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	set := make(map[string]bool, len(result.Choices))
	for _, choice := range result.Choices {
		set[choice] = true
	}
	if len(result.Choices) != 4 || !set["richtig"] {
		t.Fatalf("choices = %q, want correct answer and three late distractors", result.Choices)
	}
	for _, answer := range []string{"late option one", "late option two", "late option three"} {
		if !set[answer] {
			t.Errorf("choice %q missing after page traversal: %q", answer, result.Choices)
		}
	}
}

func TestStudyChoicePracticesGermanArticlesInBothDirections(t *testing.T) {
	f := newStudyRoutesFixture(t)
	ctx := context.Background()
	if _, err := f.database.SQL.ExecContext(ctx, `
		UPDATE decks SET lang_target = 'de', lang_native = 'pl' WHERE id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.ExecContext(ctx, `
		UPDATE notes SET term = 'die Stimmung', translation = 'nastrój'
		WHERE deck_id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	var noteID int64
	if err := f.database.SQL.QueryRowContext(ctx, `SELECT id FROM notes WHERE deck_id = ?`, f.ownerDeckID).Scan(&noteID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.ExecContext(ctx, `
		INSERT INTO cards(note_id, user_id, direction, state) VALUES (?, ?, 'reverse', 0)`, noteID, f.ownerID); err != nil {
		t.Fatal(err)
	}
	var reverseCardID int64
	if err := f.database.SQL.QueryRowContext(ctx, `
		SELECT id FROM cards WHERE note_id = ? AND direction = 'reverse'`, noteID).Scan(&reverseCardID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.Exec(`UPDATE cards SET state = ? WHERE note_id = ?`, srs.Review, noteID); err != nil {
		t.Fatal(err)
	}
	for _, cardID := range []int64{f.cardID, reverseCardID} {
		response := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/choice-options",
			`{"card_id":`+strconv.FormatInt(cardID, 10)+`}`, f.ownerCookie)
		var result study.ChoiceOptions
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil ||
			result.ArticlePrompt != "Stimmung" || strings.Join(result.Choices, "/") != "der/die/das" {
			t.Fatalf("German article options = %d/%s, want article-less prompt and three articles", response.Code, response.Body)
		}
		for _, tc := range []struct {
			answer string
			match  string
			rating srs.Rating
		}{{"die", "exact", srs.Good}, {"das", "wrong", srs.Again}} {
			checked := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/check-answer",
				mustStudyJSON(t, study.CheckAnswerInput{CardID: cardID, Answer: tc.answer, Mode: "choice"}), f.ownerCookie)
			var match study.AnswerResult
			if checked.Code != http.StatusOK || json.Unmarshal(checked.Body.Bytes(), &match) != nil ||
				match.Match != tc.match || match.SuggestedRating != tc.rating || match.CorrectAnswer != "die Stimmung" {
				t.Errorf("check article %q = %d/%s, want %s and die Stimmung", tc.answer, checked.Code, checked.Body, tc.match)
			}
		}
	}
}

func TestStudyChoiceAnswerIsExactGoodOrWrongAgain(t *testing.T) {
	f := newStudyRoutesFixture(t)
	if _, err := f.database.SQL.Exec(`
		UPDATE decks SET lang_target = 'de', lang_native = 'pl' WHERE id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.Exec(`
		UPDATE notes SET translation = 'pies', alternatives = '["kundel"]' WHERE deck_id = ?`, f.ownerDeckID); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		answer string
		match  string
		rating int
	}{{"pies", "exact", int(srs.Good)}, {"kundel", "wrong", int(srs.Again)}, {"PIES", "wrong", int(srs.Again)}, {"piesz", "wrong", int(srs.Again)}} {
		body, err := json.Marshal(study.CheckAnswerInput{CardID: f.cardID, Answer: test.answer, Mode: "choice"})
		if err != nil {
			t.Fatal(err)
		}
		response := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/check-answer", string(body), f.ownerCookie)
		if response.Code != http.StatusOK {
			t.Fatalf("choice check %q = %d/%s, want 200", test.answer, response.Code, response.Body)
		}
		var result study.AnswerResult
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if result.Match != test.match || int(result.SuggestedRating) != test.rating {
			t.Errorf("choice check %q = %+v, want %s/%d", test.answer, result, test.match, test.rating)
		}
	}
	if _, err := f.database.SQL.Exec(`UPDATE cards SET suspended = 1 WHERE id = ?`, f.cardID); err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(study.CheckAnswerInput{CardID: f.cardID, Answer: "pies", Mode: "choice"})
	response := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/check-answer", string(body), f.ownerCookie)
	if response.Code != http.StatusConflict {
		t.Errorf("suspended choice answer = %d/%s, want 409", response.Code, response.Body)
	}
}

func TestStudyChoiceReviewLogsChoiceModeForPreviouslyStudiedCards(t *testing.T) {
	f := newStudyRoutesFixture(t)
	first := study.ReviewInput{
		ID: "018f0f3e-7b00-7000-8000-000000000041", CardID: f.cardID,
		Rating: srs.Good, Mode: "choice", ReviewedAt: f.now,
	}
	response := studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/review", mustStudyJSON(t, first), f.ownerCookie)
	if response.Code != http.StatusOK {
		t.Fatalf("choice review = %d/%s, want 200", response.Code, response.Body)
	}
	log, err := f.database.Queries().GetReviewLog(context.Background(), first.ID)
	if err != nil || log.Mode != "choice" || log.Rating != int64(srs.Good) {
		t.Fatalf("choice review log = %+v, %v; want choice/Good", log, err)
	}
	second := first
	second.ID = "018f0f3e-7b00-7000-8000-000000000042"
	second.ReviewedAt = f.now.Add(time.Minute)
	response = studyRoutesRequest(f.handler, http.MethodPost, "/api/v1/study/review", mustStudyJSON(t, second), f.ownerCookie)
	if response.Code != http.StatusOK {
		t.Fatalf("choice review on a non-New card = %d/%s, want 200", response.Code, response.Body)
	}
	log, err = f.database.Queries().GetReviewLog(context.Background(), second.ID)
	if err != nil || log.Mode != "choice" || log.StateBefore == int64(srs.New) {
		t.Fatalf("second choice review log = %+v, %v; want non-new choice review", log, err)
	}
}

func addStudyChoiceNote(t *testing.T, f *studyRoutesFixture, deckID int64, term, translation, alternatives, direction string) int64 {
	t.Helper()
	result, err := f.database.SQL.Exec(`INSERT INTO notes(deck_id, term, term_key, translation, alternatives) VALUES (?, ?, ?, ?, ?)`,
		deckID, term, term, translation, alternatives)
	if err != nil {
		t.Fatalf("insert choice note %q: %v", term, err)
	}
	noteID, err := result.LastInsertId()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.database.SQL.Exec(`INSERT INTO cards(note_id, user_id, direction, state) VALUES (?, ?, ?, ?)`,
		noteID, f.ownerID, direction, srs.New); err != nil {
		t.Fatalf("insert choice card %q: %v", term, err)
	}
	return noteID
}
