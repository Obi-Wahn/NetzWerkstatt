package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testGeheim = "geheimnis-fuer-tests-0123456789abcdef"

func zTestServer(t *testing.T) (*Server, http.Handler) {
	t.Helper()
	pfad := filepath.Join(t.TempDir(), "daten.json")
	st := loadStore(pfad)
	srv := &Server{port: 8080, store: st, teacherTokens: map[string]time.Time{"notzugang": time.Now()},
		codeFails: map[string]*codeFail{}, z: neueZentrale(testGeheim, pfad)}
	return srv, srv.routes()
}

var zNonce int

// schluessel baut einen Einmal-Schlüssel, wie ihn die Zentrale schickt.
func schluessel(geheim string, k zSchluessel) string {
	zNonce++
	k.V, k.App = 1, "netzwerkstatt"
	if k.Exp == 0 {
		k.Exp = time.Now().Unix() + 60
	}
	if k.N == "" {
		k.N = "nonce-" + strings.Repeat("x", 4) + string(rune('a'+zNonce%26)) + time.Now().Format("150405.000000000")
	}
	roh, _ := json.Marshal(k)
	teil := base64.RawURLEncoding.EncodeToString(roh)
	mac := hmac.New(sha256.New, []byte(geheim))
	mac.Write([]byte(teil))
	return teil + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func zCall(t *testing.T, h http.Handler, method, url, token, klasse string, body any) (int, map[string]any) {
	t.Helper()
	var buf strings.Builder
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, url, strings.NewReader(buf.String()))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if klasse != "" {
		req.Header.Set("X-Klasse", klasse)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

var k5a = zKlasse{ID: "a1b2c3d4", Name: "5a"}
var k6b = zKlasse{ID: "e5f6a7b8", Name: "6b"}

func zLogin(t *testing.T, h http.Handler, k zSchluessel) (int, map[string]any) {
	t.Helper()
	return zCall(t, h, "POST", "/api/zentrale/login", "", "", map[string]string{"key": schluessel(testGeheim, k)})
}

func TestZentraleGeheimnisUndInfo(t *testing.T) {
	const neu, alt = "ZENTRALE_SCHLUESSEL", "NETZWERKSTATT_ZENTRALE_SCHLUESSEL"
	for _, f := range []struct{ neu, alt, will string }{
		{"n1", "a1", "n1"}, {"", "a1", "a1"}, {"n1", "", "n1"}, {" ", "a1", "a1"}, {"", "", ""},
	} {
		t.Setenv(neu, f.neu)
		t.Setenv(alt, f.alt)
		if g := zentraleGeheimnis(); g != f.will {
			t.Errorf("%+v: %q", f, g)
		}
		if os.Getenv(neu)+os.Getenv(alt) != "" {
			t.Error("Das Geheimnis steht noch in der Umgebung")
		}
	}
	_, h := zTestServer(t)
	_, info := zCall(t, h, "GET", "/api/info", "", "", nil)
	a, _ := info["anmeldung"].(map[string]any)
	if info["app"] != "netzwerkstatt" || info["zentraleAktiv"] != true || a["lehrkraft"] != "/lehrer" || a["schueler"] != "/" || a["namensliste"] != false {
		t.Errorf("info: %v", info)
	}
}

func TestZentraleSchluessel(t *testing.T) {
	_, h := zTestServer(t)
	gut := schluessel(testGeheim, zSchluessel{Rolle: "lehrkraft", ID: "mueller", Name: "Frau Müller", Klassen: []zKlasse{k5a}})

	// Falsches Geheimnis, abgelaufen, falsche App
	for name, key := range map[string]string{
		"falsches Geheimnis": schluessel("ein-ganz-anderes-geheimnis-0123456789", zSchluessel{Rolle: "lehrkraft", ID: "x", Klassen: []zKlasse{k5a}}),
		"abgelaufen":         schluessel(testGeheim, zSchluessel{Rolle: "lehrkraft", ID: "x", Exp: time.Now().Unix() - 5}),
		"verändert":          strings.Replace(gut, gut[:3], "eyK", 1),
		"Unsinn":             "abc",
	} {
		if code, r := zCall(t, h, "POST", "/api/zentrale/login", "", "", map[string]string{"key": key}); code != 403 {
			t.Fatalf("%s: %d %v", name, code, r)
		}
	}

	// Gültig, aber nur einmal
	if code, r := zCall(t, h, "POST", "/api/zentrale/login", "", "", map[string]string{"key": gut}); code != 200 || r["token"] == nil {
		t.Fatalf("gültiger Schlüssel: %d %v", code, r)
	}
	if code, _ := zCall(t, h, "POST", "/api/zentrale/login", "", "", map[string]string{"key": gut}); code != 403 {
		t.Fatalf("zweite Nutzung: %d", code)
	}

	// Ohne Zentrale gibt es den Weg nicht
	_, h2, _ := testServer(t)
	if code, _ := zCall(t, h2, "POST", "/api/zentrale/login", "", "", map[string]string{"key": gut}); code != 404 {
		t.Fatalf("ohne Zentrale: %d", code)
	}
}

func TestZentraleKlassenGetrennt(t *testing.T) {
	srv, h := zTestServer(t)

	_, r := zLogin(t, h, zSchluessel{Rolle: "lehrkraft", ID: "mueller", Name: "Frau Müller", Klassen: []zKlasse{k5a}})
	mueller := r["token"].(string)
	_, r = zLogin(t, h, zSchluessel{Rolle: "lehrkraft", ID: "becker", Name: "Herr Becker", Klassen: []zKlasse{k6b, k5a}})
	becker := r["token"].(string)

	// Je Klasse eine eigene Datei
	for _, c := range []zKlasse{k5a, k6b} {
		if _, err := os.Stat(srv.z.pfad(c.ID)); err != nil {
			t.Fatalf("Datei für %s fehlt: %v", c.Name, err)
		}
	}

	// Kind in der 5a
	code, r := zLogin(t, h, zSchluessel{Rolle: "kind", ID: "k1", Name: "Mia", Klassen: []zKlasse{k5a}})
	if code != 200 || !strings.HasPrefix(r["token"].(string), k5a.ID+".") {
		t.Fatalf("Kind anmelden: %d %v", code, r)
	}
	mia := r["token"].(string)
	// Wieder anmelden: dasselbe Kind
	_, r = zLogin(t, h, zSchluessel{Rolle: "kind", ID: "k1", Name: "Mia", Klassen: []zKlasse{k5a}})
	if r["token"] != mia {
		t.Fatalf("zweite Anmeldung gibt ein neues Kind: %v", r)
	}
	if code, r := zCall(t, h, "PUT", "/api/work/zwei-pcs", mia, "", map[string]any{"network": map[string]any{"a": 1}}); code != 200 {
		t.Fatalf("Arbeit speichern: %d %v", code, r)
	}
	if code, r := zCall(t, h, "GET", "/api/me", mia, "", nil); code != 200 || r["name"] != "Mia" {
		t.Fatalf("me: %d %v", code, r)
	}

	// Frau Müller sieht Mia in der 5a
	code, r = zCall(t, h, "GET", "/api/teacher/overview", mueller, k5a.ID, nil)
	if code != 200 || len(r["students"].([]any)) != 1 {
		t.Fatalf("Übersicht 5a: %d %v", code, r)
	}
	z := r["zentrale"].(map[string]any)
	if z["klasse"] != k5a.ID || z["admin"] != false || len(z["klassen"].([]any)) != 1 {
		t.Fatalf("Zentrale-Angaben: %v", z)
	}
	// … ohne Kopf die erste ihrer Klassen
	if _, r = zCall(t, h, "GET", "/api/teacher/overview", mueller, "", nil); r["zentrale"].(map[string]any)["klasse"] != k5a.ID {
		t.Fatalf("Standardklasse: %v", r["zentrale"])
	}
	// … aber nicht die 6b und nicht die bisherigen Daten
	if code, _ := zCall(t, h, "GET", "/api/teacher/overview", mueller, k6b.ID, nil); code != 403 {
		t.Fatalf("fremde Klasse: %d", code)
	}
	if code, _ := zCall(t, h, "GET", "/api/teacher/overview", mueller, bisher, nil); code != 403 {
		t.Fatalf("bisherige Daten: %d", code)
	}
	// Herr Becker: 6b ist leer
	if _, r = zCall(t, h, "GET", "/api/teacher/overview", becker, k6b.ID, nil); len(r["students"].([]any)) != 0 {
		t.Fatalf("6b nicht leer: %v", r["students"])
	}

	// Freigaben je Klasse
	if code, r := zCall(t, h, "POST", "/api/teacher/unlock", becker, k6b.ID, map[string]any{"tasks": []string{"dhcp"}, "unlocked": false}); code != 200 {
		t.Fatalf("sperren: %d %v", code, r)
	}
	_, r5 := zCall(t, h, "GET", "/api/teacher/overview", becker, k5a.ID, nil)
	_, r6 := zCall(t, h, "GET", "/api/teacher/overview", becker, k6b.ID, nil)
	if r5["unlocked"].(map[string]any)["dhcp"] != true || r6["unlocked"].(map[string]any)["dhcp"] == true {
		t.Fatalf("Freigaben vermischt: 5a %v / 6b %v", r5["unlocked"], r6["unlocked"])
	}

	// Klassen kommen aus der Zentrale
	if code, _ := zCall(t, h, "POST", "/api/teacher/class-add", becker, k6b.ID, map[string]string{"name": "7c"}); code != 403 {
		t.Fatalf("Klasse anlegen in Klassendatei: %d", code)
	}
	// Passwort nur für den Notzugang
	if code, _ := zCall(t, h, "GET", "/api/teacher/password", becker, "", nil); code != 403 {
		t.Fatalf("Passwort für Lehrkraft: %d", code)
	}
	if code, r := zCall(t, h, "GET", "/api/teacher/password", "notzugang", "", nil); code != 200 || r["password"] == "" {
		t.Fatalf("Passwort für Notzugang: %d %v", code, r)
	}
	_, r = zLogin(t, h, zSchluessel{Rolle: "admin", ID: "wagner", Name: "Herr Wagner"})
	if code, _ := zCall(t, h, "GET", "/api/teacher/password", r["token"].(string), "", nil); code != 200 {
		t.Fatalf("Passwort für Admin aus der Zentrale: %d", code)
	}

	// Baukasten: je Lehrkraft einer, in der Klasse
	_, rm := zCall(t, h, "POST", "/api/teacher/workshop", mueller, k5a.ID, nil)
	_, rb := zCall(t, h, "POST", "/api/teacher/workshop", becker, k5a.ID, nil)
	if rm["token"] == rb["token"] || !strings.HasPrefix(rm["token"].(string), k5a.ID+".") {
		t.Fatalf("Baukasten: %v / %v", rm, rb)
	}
	if code, r := zCall(t, h, "GET", "/api/me", rm["token"].(string), "", nil); code != 200 || r["preview"] != true {
		t.Fatalf("Baukasten me: %d %v", code, r)
	}

	// Notzugang sieht alle Klassen und die bisherigen Daten
	_, r = zCall(t, h, "GET", "/api/teacher/overview", "notzugang", "", nil)
	z = r["zentrale"].(map[string]any)
	if z["notzugang"] != true || len(z["klassen"].([]any)) != 2 {
		t.Fatalf("Notzugang: %v", z)
	}
	if code, r := zCall(t, h, "GET", "/api/teacher/overview", "notzugang", bisher, nil); code != 200 || r["zentrale"].(map[string]any)["klasse"] != bisher {
		t.Fatalf("Notzugang bisherige Daten: %d %v", code, r)
	}

	// Ein Token einer Klasse gilt nicht in einer anderen
	fremd := k6b.ID + strings.TrimPrefix(mia, k5a.ID)
	if code, _ := zCall(t, h, "GET", "/api/me", fremd, "", nil); code != 401 {
		t.Fatalf("Token in fremder Klasse: %d", code)
	}
	// Daten landen in der Datei der Klasse
	srv.z.flushAll()
	b, _ := os.ReadFile(srv.z.pfad(k5a.ID))
	if !strings.Contains(string(b), `"klassenName":"5a"`) || !strings.Contains(string(b), `"zid":"k1"`) {
		t.Fatalf("Datei der 5a: %s", b)
	}
	if b, _ := os.ReadFile(srv.store.path); strings.Contains(string(b), "Mia") {
		t.Fatal("Mia steht in den bisherigen Daten")
	}
}

func TestZentraleKlassenTicketUndAbmelden(t *testing.T) {
	_, h := zTestServer(t)
	code, r := zLogin(t, h, zSchluessel{Rolle: "klasse", Klassen: []zKlasse{k5a}})
	if code != 200 || r["ticket"] == nil || r["className"] != "5a" {
		t.Fatalf("Klassen-Zugang: %d %v", code, r)
	}
	ticket := r["ticket"].(string)

	// Anmelden mit Name und eigenem Code, ohne Raumcode
	code, r = zCall(t, h, "POST", "/api/login", "", "", map[string]string{"name": "Ben", "code": "1234", "ticket": ticket})
	if code != 200 || !strings.HasPrefix(r["token"].(string), k5a.ID+".") {
		t.Fatalf("Anmelden mit Ticket: %d %v", code, r)
	}
	ben := r["token"].(string)
	if code, _ := zCall(t, h, "POST", "/api/login", "", "", map[string]string{"name": "Ben", "code": "1234", "ticket": "falsch"}); code != 410 {
		t.Fatalf("falsches Ticket: %d", code)
	}

	// Kind über die Zentrale
	_, r = zLogin(t, h, zSchluessel{Rolle: "kind", ID: "k7", Name: "Ida", Klassen: []zKlasse{k5a}})
	ida := r["token"].(string)

	// „Alle abmelden“ aus der Zentrale
	if code, r := zLogin(t, h, zSchluessel{Rolle: "abmelden", Klassen: []zKlasse{k5a}}); code != 404 && code != 400 {
		_ = r // login kennt die Rolle nicht
	}
	key := schluessel(testGeheim, zSchluessel{Rolle: "abmelden", Klassen: []zKlasse{k5a}})
	if code, r := zCall(t, h, "POST", "/api/zentrale/abmelden", "", "", map[string]string{"key": key}); code != 200 || r["abgemeldet"] != float64(2) {
		t.Fatalf("abmelden: %d %v", code, r)
	}
	for _, tok := range []string{ben, ida} {
		if code, _ := zCall(t, h, "GET", "/api/me", tok, "", nil); code != 401 {
			t.Fatalf("nach dem Abmelden noch angemeldet: %d", code)
		}
	}
	if code, _ := zCall(t, h, "POST", "/api/login", "", "", map[string]string{"name": "Ben", "code": "1234", "ticket": ticket}); code != 410 {
		t.Fatalf("Ticket gilt nach dem Abmelden noch: %d", code)
	}
	// Ein anderer Schlüssel taugt nicht zum Abmelden
	key = schluessel(testGeheim, zSchluessel{Rolle: "lehrkraft", ID: "x", Klassen: []zKlasse{k5a}})
	if code, _ := zCall(t, h, "POST", "/api/zentrale/abmelden", "", "", map[string]string{"key": key}); code != 403 {
		t.Fatalf("abmelden mit Lehrkraft-Schlüssel: %d", code)
	}
}

func TestZentraleAufgabeKopieren(t *testing.T) {
	_, h := zTestServer(t)
	_, r := zLogin(t, h, zSchluessel{Rolle: "lehrkraft", ID: "becker", Name: "Herr Becker", Klassen: []zKlasse{k5a, k6b}})
	becker := r["token"].(string)
	aufgabe := map[string]any{"task": map[string]any{"id": "eigen-router", "title": "Router", "goals": []any{}}}
	if code, r := zCall(t, h, "POST", "/api/teacher/custom", becker, k5a.ID, aufgabe); code != 200 {
		t.Fatalf("Aufgabe anlegen: %d %v", code, r)
	}
	if code, r := zCall(t, h, "POST", "/api/teacher/custom-copy", becker, k5a.ID, map[string]string{"id": "eigen-router", "to": k6b.ID}); code != 200 {
		t.Fatalf("kopieren: %d %v", code, r)
	}
	_, r = zCall(t, h, "GET", "/api/teacher/overview", becker, k6b.ID, nil)
	if len(r["customTasks"].([]any)) != 1 {
		t.Fatalf("Aufgabe nicht in der 6b: %v", r["customTasks"])
	}
	// Noch einmal: ersetzt statt doppelt
	_, r = zCall(t, h, "POST", "/api/teacher/custom-copy", becker, k5a.ID, map[string]string{"id": "eigen-router", "to": k6b.ID})
	if r["replaced"] != true {
		t.Fatalf("zweites Kopieren: %v", r)
	}
	// In eine fremde Klasse nicht
	if code, _ := zCall(t, h, "POST", "/api/teacher/custom-copy", becker, k5a.ID, map[string]string{"id": "eigen-router", "to": "ffff0000"}); code != 403 {
		t.Fatalf("fremde Klasse: %d", code)
	}
}

func TestZentraleKlasseSichernLoeschenEinspielen(t *testing.T) {
	srv, h := zTestServer(t)
	_, r := zLogin(t, h, zSchluessel{Rolle: "kind", ID: "k1", Name: "Mia", Klassen: []zKlasse{k5a}})
	mia := r["token"].(string)
	klasse := func(rolle, inhalt, hash string) (int, map[string]any) {
		key := schluessel(testGeheim, zSchluessel{Rolle: rolle, Klassen: []zKlasse{k5a}, Hash: hash})
		return zCall(t, h, "POST", "/api/zentrale/klasse", "", "", map[string]string{"key": key, "inhalt": inhalt})
	}

	// Sichern liefert die Datei der Klasse und was darin steckt
	code, r := klasse("klasse-sichern", "", "")
	if code != 200 || r["beschreibung"] != "1 Kind, 0 Arbeiten" {
		t.Fatalf("sichern: %d %v", code, r)
	}
	dateien := r["dateien"].(map[string]any)
	datei := dateien[k5a.ID+".json"].(string)
	if roh, _ := base64.StdEncoding.DecodeString(datei); !strings.Contains(string(roh), "Mia") {
		t.Fatalf("gesicherte Datei: %s", roh)
	}
	// Ein Schlüssel für eine andere Aufgabe reicht nicht
	if code, _ := klasse("lehrkraft", "", ""); code != 403 {
		t.Fatalf("fremde Rolle: %d", code)
	}

	// Löschen: Datei weg, Mia abgemeldet
	if code, r := klasse("klasse-loeschen", "", ""); code != 200 || r["beschreibung"] != "1 Kind, 0 Arbeiten" {
		t.Fatalf("löschen: %d %v", code, r)
	}
	if _, err := os.Stat(srv.z.pfad(k5a.ID)); !os.IsNotExist(err) {
		t.Fatal("Datei der Klasse ist noch da")
	}
	if code, _ := zCall(t, h, "GET", "/api/me", mia, "", nil); code != 401 {
		t.Fatalf("nach dem Löschen noch angemeldet: %d", code)
	}
	srv.z.flushAll()
	if _, err := os.Stat(srv.z.pfad(k5a.ID)); !os.IsNotExist(err) {
		t.Fatal("Datei der Klasse wurde wieder angelegt")
	}

	// Einspielen nur mit passender Prüfsumme
	inhaltRoh, _ := json.Marshal(map[string]string{k5a.ID + ".json": datei})
	inhalt := base64.StdEncoding.EncodeToString(inhaltRoh)
	summe := sha256.Sum256([]byte(inhalt))
	if code, _ := klasse("klasse-einspielen", inhalt, strings.Repeat("0", 64)); code != 403 {
		t.Fatalf("falsche Prüfsumme: %d", code)
	}
	fremd, _ := json.Marshal(map[string]string{"../boese.json": datei})
	fb := base64.StdEncoding.EncodeToString(fremd)
	fs := sha256.Sum256([]byte(fb))
	if code, _ := klasse("klasse-einspielen", fb, hex.EncodeToString(fs[:])); code != 400 {
		t.Fatalf("fremder Dateiname: %d", code)
	}
	if code, r := klasse("klasse-einspielen", inhalt, hex.EncodeToString(summe[:])); code != 200 {
		t.Fatalf("einspielen: %d %v", code, r)
	}
	if code, r := klasse("klasse-sichern", "", ""); code != 200 || r["beschreibung"] != "1 Kind, 0 Arbeiten" {
		t.Fatalf("nach dem Einspielen: %d %v", code, r)
	}
	// Ohne Zentrale gibt es den Aufruf nicht
	srv.z = nil
	if code, _ := zCall(t, h, "POST", "/api/zentrale/klasse", "", "", map[string]string{"key": "x"}); code != 404 {
		t.Fatalf("ohne Zentrale: %d", code)
	}
}
