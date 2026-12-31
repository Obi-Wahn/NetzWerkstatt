// Betrieb mit der Schulapp-Zentrale.
//
// Startet die Zentrale die NetzWerkstatt, gibt sie ihr ein Geheimnis mit
// (Umgebungsvariable ZENTRALE_SCHLUESSEL, bei einer älteren Zentrale
// NETZWERKSTATT_ZENTRALE_SCHLUESSEL). Dann gilt:
//
//   - Jede Klasse der Zentrale hat hier eine eigene Datendatei im Ordner
//     „netzwerkstatt-klassen“ neben der Datendatei. Darin steht dasselbe wie
//     sonst in der einen Datei, nur ohne weitere Klassen. Mehrere Klassen
//     arbeiten so gleichzeitig.
//   - Lehrkräfte und Kinder kommen mit einem Einmal-Schlüssel der Zentrale
//     angemeldet an (…/lehrer#zentrale=… bzw. …/#zentrale=…). Der Schlüssel
//     ist mit dem Geheimnis unterschrieben, gilt eine Minute und nur einmal.
//   - Eine Lehrkraft sieht nur die Klassen, die im Schlüssel stehen.
//   - Die Zentrale kann die Daten einer Klasse sichern, löschen und wieder
//     einspielen (POST /api/zentrale/klasse, Rollen klasse-sichern,
//     klasse-loeschen und klasse-einspielen).
//   - Die bisherige Datendatei bleibt, wie sie ist. Admins sehen sie als
//     „Bisherige Daten“. Das Lehrer-Passwort bleibt als Notzugang: Wer es kennt,
//     sieht alle Klassen.
//
// Ohne Geheimnis läuft die NetzWerkstatt wie immer.
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// zentraleApp ist der Name dieser App im Einmal-Schlüssel und unter /api/info.
const zentraleApp = "netzwerkstatt"

// zentraleGeheimnis liest das Geheimnis der Zentrale: zuerst unter dem Namen, der
// für alle Apps gilt, sonst unter dem früheren. Danach steht es nicht mehr in der
// Umgebung, damit kein anderes Programm es erbt.
func zentraleGeheimnis() string {
	geheim := ""
	for _, name := range []string{"ZENTRALE_SCHLUESSEL", "NETZWERKSTATT_ZENTRALE_SCHLUESSEL"} {
		if geheim == "" {
			geheim = strings.TrimSpace(os.Getenv(name))
		}
		os.Unsetenv(name)
	}
	return geheim
}

// Bisher: Kennung der bisherigen Datendatei in der Klassenauswahl (nur Admins).
const bisher = "bisher"

// So lange gilt ein Klassen-Zugang (Klasse ohne Kinderliste in der Zentrale).
const ticketDauer = 12 * time.Hour

var zKlassenID = regexp.MustCompile(`^[0-9a-f]{4,32}$`)

type zKlasse struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// zSchluessel: Inhalt eines Einmal-Schlüssels der Zentrale.
type zSchluessel struct {
	V       int       `json:"v"`
	App     string    `json:"app"`
	Rolle   string    `json:"rolle"` // admin, lehrkraft, kind, klasse, abmelden, klasse-sichern, -loeschen, -einspielen
	ID      string    `json:"id"`    // Konto oder Kind
	Name    string    `json:"name"`
	Klassen []zKlasse `json:"klassen"`
	Exp     int64     `json:"exp"`
	N       string    `json:"n"`              // Zufallsnummer, gilt nur einmal
	Hash    string    `json:"hash,omitempty"` // klasse-einspielen: SHA-256 des mitgeschickten Inhalts
}

// zSitzung: eine Lehrkraft, die über die Zentrale (oder mit dem Notzugang) angemeldet ist.
type zSitzung struct {
	konto   string
	name    string
	admin   bool
	alle    bool // Notzugang mit dem Lehrer-Passwort: alle Klassen
	klassen []zKlasse
}

type zTicket struct {
	klasse string
	bis    time.Time
}

type zentrale struct {
	geheim  []byte
	ordner  string
	mu      sync.Mutex
	stores  map[string]*Store
	nonces  map[string]int64
	tickets map[string]zTicket
}

func neueZentrale(geheim, datenDatei string) *zentrale {
	return &zentrale{
		geheim:  []byte(geheim),
		ordner:  filepath.Join(filepath.Dir(datenDatei), "netzwerkstatt-klassen"),
		stores:  map[string]*Store{},
		nonces:  map[string]int64{},
		tickets: map[string]zTicket{},
	}
}

// pruefen liest einen Einmal-Schlüssel und prüft Unterschrift, Ablauf und Einmaligkeit.
func (z *zentrale) pruefen(text string) (*zSchluessel, error) {
	ungueltig := errors.New("Die Anmeldung über die Zentrale hat nicht geklappt. Bitte in der Zentrale noch einmal öffnen.")
	teile := strings.SplitN(strings.TrimSpace(text), ".", 2)
	if len(teile) != 2 || len(text) > 8000 {
		return nil, ungueltig
	}
	sig, err := base64.RawURLEncoding.DecodeString(teile[1])
	if err != nil {
		return nil, ungueltig
	}
	mac := hmac.New(sha256.New, z.geheim)
	mac.Write([]byte(teile[0]))
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return nil, ungueltig
	}
	roh, err := base64.RawURLEncoding.DecodeString(teile[0])
	if err != nil {
		return nil, ungueltig
	}
	var k zSchluessel
	if json.Unmarshal(roh, &k) != nil || k.V != 1 || k.App != zentraleApp || len(k.N) < 8 {
		return nil, ungueltig
	}
	jetzt := time.Now().Unix()
	if k.Exp < jetzt || k.Exp > jetzt+300 {
		return nil, errors.New("Die Anmeldung ist abgelaufen. Bitte in der Zentrale noch einmal öffnen.")
	}
	z.mu.Lock()
	defer z.mu.Unlock()
	for n, bis := range z.nonces {
		if bis < jetzt {
			delete(z.nonces, n)
		}
	}
	if _, schon := z.nonces[k.N]; schon {
		return nil, errors.New("Diese Anmeldung wurde schon benutzt. Bitte in der Zentrale noch einmal öffnen.")
	}
	z.nonces[k.N] = k.Exp
	sauber := []zKlasse{}
	for _, c := range k.Klassen {
		if zKlassenID.MatchString(c.ID) {
			sauber = append(sauber, zKlasse{ID: c.ID, Name: normClassName(c.Name)})
		}
	}
	k.Klassen = sauber
	k.Name = normName(k.Name)
	return &k, nil
}

func (z *zentrale) pfad(id string) string { return filepath.Join(z.ordner, id+".json") }

// vorhanden: die Daten einer Klasse, wenn es sie hier schon gibt (sonst nil).
func (z *zentrale) vorhanden(id string) *Store {
	if !zKlassenID.MatchString(id) {
		return nil
	}
	z.mu.Lock()
	defer z.mu.Unlock()
	if s := z.stores[id]; s != nil {
		return s
	}
	if _, err := os.Stat(z.pfad(id)); err != nil {
		return nil
	}
	return z.ladenLocked(id)
}

func (z *zentrale) ladenLocked(id string) *Store {
	s := loadStore(z.pfad(id))
	s.zid = id
	z.stores[id] = s
	return s
}

// oeffnen: die Daten einer Klasse, beim ersten Mal neu angelegt. Der Name kommt aus der Zentrale.
func (z *zentrale) oeffnen(c zKlasse) (*Store, error) {
	if !zKlassenID.MatchString(c.ID) {
		return nil, errors.New("Ungültige Klasse.")
	}
	z.mu.Lock()
	s := z.stores[c.ID]
	if s == nil {
		if err := os.MkdirAll(z.ordner, 0o700); err != nil {
			z.mu.Unlock()
			return nil, fmt.Errorf("Der Ordner für die Klassen ließ sich nicht anlegen: %v", err)
		}
		s = z.ladenLocked(c.ID)
	}
	z.mu.Unlock()
	if c.Name != "" {
		s.mu.Lock()
		if s.ZName != c.Name {
			s.ZName = c.Name
			s.saveLocked()
		}
		s.mu.Unlock()
	}
	return s, nil
}

// alleKlassen: alle Klassen, die hier Daten haben (für den Notzugang).
func (z *zentrale) alleKlassen() []zKlasse {
	eintraege, _ := os.ReadDir(z.ordner)
	out := []zKlasse{}
	for _, e := range eintraege {
		id := strings.TrimSuffix(e.Name(), ".json")
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") || !zKlassenID.MatchString(id) {
			continue
		}
		if s := z.vorhanden(id); s != nil {
			s.mu.Lock()
			name := s.ZName
			s.mu.Unlock()
			if name == "" {
				name = "Klasse " + id
			}
			out = append(out, zKlasse{ID: id, Name: name})
		}
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out
}

// loeschen entfernt die Daten einer Klasse samt ihrer Klassen-Zugänge.
func (z *zentrale) loeschen(id string) error {
	if !zKlassenID.MatchString(id) {
		return errors.New("Ungültige Klasse.")
	}
	z.mu.Lock()
	defer z.mu.Unlock()
	if s := z.stores[id]; s != nil {
		// Ein Schreibvorgang, der gerade läuft, soll die Datei nicht wieder anlegen.
		s.wmu.Lock()
		s.mu.Lock()
		s.dirty = false
		s.mu.Unlock()
		defer s.wmu.Unlock()
	}
	delete(z.stores, id)
	for t, v := range z.tickets {
		if v.klasse == id {
			delete(z.tickets, t)
		}
	}
	if err := os.Remove(z.pfad(id)); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("Die Daten der Klasse ließen sich nicht löschen: %v", err)
	}
	return nil
}

// einspielen ersetzt die Daten einer Klasse durch gesicherte (aus „Klasse sichern“ der Zentrale).
func (z *zentrale) einspielen(c zKlasse, daten []byte) error {
	var probe Store
	if !zKlassenID.MatchString(c.ID) || len(daten) == 0 || json.Unmarshal(daten, &probe) != nil {
		return errors.New("Die gesicherten Daten der Klasse sind beschädigt.")
	}
	if err := z.loeschen(c.ID); err != nil {
		return err
	}
	if err := os.MkdirAll(z.ordner, 0o700); err != nil {
		return fmt.Errorf("Der Ordner für die Klassen ließ sich nicht anlegen: %v", err)
	}
	hilf := z.pfad(c.ID) + ".neu"
	if err := os.WriteFile(hilf, daten, 0o600); err != nil {
		return fmt.Errorf("Die Daten der Klasse ließen sich nicht schreiben: %v", err)
	}
	if err := os.Rename(hilf, z.pfad(c.ID)); err != nil {
		os.Remove(hilf)
		return fmt.Errorf("Die Daten der Klasse ließen sich nicht schreiben: %v", err)
	}
	_, err := z.oeffnen(c) // lädt neu und übernimmt den Namen aus der Zentrale
	return err
}

// beschreibung: was in den Daten einer Klasse steckt, für den Lösch-Dialog der Zentrale.
func (s *Store) beschreibung() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	kinder, arbeiten := 0, 0
	for _, st := range s.Students {
		if !st.Teacher {
			kinder++
		}
	}
	for _, je := range s.Works {
		arbeiten += len(je)
	}
	teile := []string{anzahl(kinder, "Kind", "Kinder"), anzahl(arbeiten, "Arbeit", "Arbeiten")}
	if n := len(s.CustomTasks); n > 0 {
		teile = append(teile, anzahl(n, "eigene Aufgabe", "eigene Aufgaben"))
	}
	return strings.Join(teile, ", ")
}

func anzahl(n int, eins, mehr string) string {
	if n == 1 {
		return "1 " + eins
	}
	return fmt.Sprintf("%d %s", n, mehr)
}

func (z *zentrale) flushAll() {
	z.mu.Lock()
	liste := make([]*Store, 0, len(z.stores))
	for _, s := range z.stores {
		liste = append(liste, s)
	}
	z.mu.Unlock()
	for _, s := range liste {
		s.flush()
	}
}

func (z *zentrale) autoSave(every time.Duration) {
	for range time.Tick(every) {
		z.flushAll()
	}
}

func (z *zentrale) ticketNeu(klasse string) string {
	t := randomToken(12)
	z.mu.Lock()
	defer z.mu.Unlock()
	for k, v := range z.tickets {
		if time.Now().After(v.bis) {
			delete(z.tickets, k)
		}
	}
	z.tickets[t] = zTicket{klasse: klasse, bis: time.Now().Add(ticketDauer)}
	return t
}

func (z *zentrale) ticketKlasse(t string) string {
	z.mu.Lock()
	defer z.mu.Unlock()
	v, ok := z.tickets[t]
	if !ok || time.Now().After(v.bis) {
		return ""
	}
	return v.klasse
}

// ---------------------------------------------------------------- Server

// sitzung: die Zentrale-Sitzung zum Lehrkraft-Token (nil = keine oder abgelaufen).
func (srv *Server) sitzung(tok string) *zSitzung {
	srv.tmu.Lock()
	defer srv.tmu.Unlock()
	last, ok := srv.teacherTokens[tok]
	if !ok || time.Since(last) > teacherIdle {
		return nil
	}
	if s := srv.zSitzungen[tok]; s != nil {
		return s
	}
	// Mit dem Lehrer-Passwort (oder vom Programm selbst) angemeldet: Notzugang
	return &zSitzung{name: "Notzugang", admin: true, alle: true}
}

func (sz *zSitzung) klassenListe(z *zentrale) []zKlasse {
	if sz.alle {
		return z.alleKlassen()
	}
	return sz.klassen
}

func (sz *zSitzung) darf(z *zentrale, id string) (zKlasse, bool) {
	for _, c := range sz.klassenListe(z) {
		if c.ID == id {
			return c, true
		}
	}
	return zKlasse{}, false
}

// outTok: Mit der Zentrale tragen Schüler-Tokens ihre Klasse vorne („klasse.token“).
func (srv *Server) outTok(s *Store, tok string) string {
	if s.zid == "" {
		return tok
	}
	return s.zid + "." + tok
}

// storeFor: Welche Daten meint diese Anfrage? Ohne Zentrale immer die eine Datei.
// Mit Zentrale: Schüler über ihr Token, Lehrkräfte über den Kopf „X-Klasse“.
// Antwortet selbst mit einem Fehler und gibt nil zurück, wenn es nicht passt.
func (srv *Server) storeFor(w http.ResponseWriter, r *http.Request) *Store {
	if srv.z == nil {
		return srv.store
	}
	tok := bearer(r)
	if i := strings.IndexByte(tok, '.'); i > 0 {
		if s := srv.z.vorhanden(tok[:i]); s != nil {
			return s
		}
		fail(w, 401, "Bitte melde dich an.")
		return nil
	}
	sz := srv.sitzung(tok)
	if sz == nil {
		return srv.store // nicht angemeldet: Die Anfrage selbst antwortet mit 401
	}
	id := r.Header.Get("X-Klasse")
	if id == bisher {
		if sz.admin {
			return srv.store
		}
		fail(w, 403, "Die bisherigen Daten sehen nur Admins.")
		return nil
	}
	liste := sz.klassenListe(srv.z)
	if id == "" {
		if len(liste) == 0 {
			if sz.admin {
				return srv.store
			}
			fail(w, 404, "Du hast in der Zentrale noch keine Klasse.")
			return nil
		}
		id = liste[0].ID
	}
	c, ok := sz.darf(srv.z, id)
	if !ok {
		fail(w, 403, "Auf diese Klasse hast du keinen Zugriff.")
		return nil
	}
	s, err := srv.z.oeffnen(c)
	if err != nil {
		fail(w, 500, err.Error())
		return nil
	}
	return s
}

// zInfo: was die Lehrkraft-Ansicht über die Zentrale wissen muss (nil = ohne Zentrale).
func (srv *Server) zInfo(r *http.Request, s *Store) map[string]any {
	if srv.z == nil {
		return nil
	}
	sz := srv.sitzung(bearer(r))
	if sz == nil {
		return nil
	}
	klasse := s.zid
	if s == srv.store {
		klasse = bisher
	}
	return map[string]any{"name": sz.name, "admin": sz.admin, "notzugang": sz.alle, "klasse": klasse,
		"klassen": sz.klassenListe(srv.z), "bisher": sz.admin}
}

// nurOhneZentrale: Klassen anlegen, umbenennen usw. gibt es mit der Zentrale nur in den bisherigen Daten.
func (srv *Server) nurOhneZentrale(w http.ResponseWriter, s *Store) bool {
	if srv.z != nil && s != srv.store {
		fail(w, 403, "Die Klassen kommen aus der Schulapp-Zentrale. Dort lassen sie sich anlegen und umbenennen.")
		return false
	}
	return true
}

func (srv *Server) zentraleRoutes(mux *http.ServeMux) {
	// Anmeldung mit dem Einmal-Schlüssel der Zentrale
	mux.HandleFunc("POST /api/zentrale/login", func(w http.ResponseWriter, r *http.Request) {
		if srv.z == nil {
			fail(w, 404, "Diese NetzWerkstatt läuft ohne Schulapp-Zentrale.")
			return
		}
		var req struct{ Key string }
		if err := readBody(r, &req); err != nil {
			fail(w, 400, "Ungültige Anfrage.")
			return
		}
		k, err := srv.z.pruefen(req.Key)
		if err != nil {
			fail(w, 403, err.Error())
			return
		}
		switch k.Rolle {
		case "admin", "lehrkraft":
			for _, c := range k.Klassen {
				if _, err := srv.z.oeffnen(c); err != nil {
					fail(w, 500, err.Error())
					return
				}
			}
			tok := randomToken(16)
			srv.tmu.Lock()
			srv.dropOldTeacherTokens()
			srv.teacherTokens[tok] = time.Now()
			if srv.zSitzungen == nil {
				srv.zSitzungen = map[string]*zSitzung{}
			}
			srv.zSitzungen[tok] = &zSitzung{konto: k.ID, name: k.Name, admin: k.Rolle == "admin", klassen: k.Klassen}
			srv.tmu.Unlock()
			writeJSON(w, 200, map[string]any{"rolle": "lehrkraft", "token": tok})
		case "kind":
			if len(k.Klassen) != 1 || k.ID == "" || k.Name == "" {
				fail(w, 400, "Ungültige Anmeldung.")
				return
			}
			s, err := srv.z.oeffnen(k.Klassen[0])
			if err != nil {
				fail(w, 500, err.Error())
				return
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			var st *Student
			for _, x := range s.Students {
				if !x.Teacher && x.ZID == k.ID {
					st = x
				}
			}
			if st == nil {
				if len(s.Students) >= maxStudentsPerClass {
					fail(w, 403, "Hier sind schon sehr viele Schülerinnen und Schüler angemeldet. Bitte sag deiner Lehrkraft Bescheid.")
					return
				}
				st = &Student{ID: randomToken(6), ZID: k.ID, Name: k.Name, Token: randomToken(16), Created: time.Now().Unix()}
				s.Students = append(s.Students, st)
			}
			st.Name = k.Name
			s.saveLocked()
			writeJSON(w, 200, map[string]any{"rolle": "kind", "token": srv.outTok(s, st.Token), "name": st.Name})
		case "klasse":
			if len(k.Klassen) != 1 {
				fail(w, 400, "Ungültige Anmeldung.")
				return
			}
			if _, err := srv.z.oeffnen(k.Klassen[0]); err != nil {
				fail(w, 500, err.Error())
				return
			}
			writeJSON(w, 200, map[string]any{"rolle": "klasse", "ticket": srv.z.ticketNeu(k.Klassen[0].ID), "klasse": k.Klassen[0].ID, "className": k.Klassen[0].Name})
		default:
			fail(w, 400, "Ungültige Anmeldung.")
		}
	})

	// „Alle abmelden“ in der Zentrale: Die Kinder einer Klasse müssen sich neu anmelden.
	mux.HandleFunc("POST /api/zentrale/abmelden", func(w http.ResponseWriter, r *http.Request) {
		if srv.z == nil {
			fail(w, 404, "Diese NetzWerkstatt läuft ohne Schulapp-Zentrale.")
			return
		}
		var req struct{ Key string }
		if err := readBody(r, &req); err != nil {
			fail(w, 400, "Ungültige Anfrage.")
			return
		}
		k, err := srv.z.pruefen(req.Key)
		if err != nil || k.Rolle != "abmelden" {
			fail(w, 403, "Ungültige Anfrage.")
			return
		}
		n := 0
		for _, c := range k.Klassen {
			s := srv.z.vorhanden(c.ID)
			if s == nil {
				continue
			}
			s.mu.Lock()
			for _, st := range s.Students {
				if !st.Teacher {
					st.Token = randomToken(16)
					n++
				}
			}
			s.saveLocked()
			s.mu.Unlock()
			srv.z.mu.Lock()
			for t, v := range srv.z.tickets {
				if v.klasse == c.ID {
					delete(srv.z.tickets, t)
				}
			}
			srv.z.mu.Unlock()
		}
		writeJSON(w, 200, map[string]any{"ok": true, "abgemeldet": n})
	})

	// Sichern, Löschen und Einspielen einer Klasse durch die Zentrale (Schuljahreswechsel).
	// Der Inhalt ist base64(JSON {Dateiname: base64(Datei)}), hier genau eine Datei „<Klasse>.json“.
	mux.HandleFunc("POST /api/zentrale/klasse", func(w http.ResponseWriter, r *http.Request) {
		if srv.z == nil {
			fail(w, 404, "Diese NetzWerkstatt läuft ohne Schulapp-Zentrale.")
			return
		}
		var req struct{ Key, Inhalt string }
		b, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
		if err != nil || json.Unmarshal(b, &req) != nil {
			fail(w, 400, "Ungültige Anfrage.")
			return
		}
		k, err := srv.z.pruefen(req.Key)
		if err != nil || len(k.Klassen) != 1 || !strings.HasPrefix(k.Rolle, "klasse-") {
			fail(w, 403, "Ungültige Anfrage.")
			return
		}
		id := k.Klassen[0].ID
		switch k.Rolle {
		case "klasse-sichern":
			dateien := map[string]string{}
			beschreibung := ""
			if s := srv.z.vorhanden(id); s != nil {
				s.mu.Lock()
				s.dirty = true // frisch schreiben, damit die Datei alles enthält
				s.mu.Unlock()
				s.flush()
				inhalt, err := os.ReadFile(srv.z.pfad(id))
				if err != nil {
					fail(w, 500, "Die Daten der Klasse ließen sich nicht lesen.")
					return
				}
				dateien[id+".json"] = base64.StdEncoding.EncodeToString(inhalt)
				beschreibung = s.beschreibung()
			}
			writeJSON(w, 200, map[string]any{"ok": true, "dateien": dateien, "beschreibung": beschreibung})
		case "klasse-loeschen":
			beschreibung := ""
			if s := srv.z.vorhanden(id); s != nil {
				beschreibung = s.beschreibung()
			}
			if err := srv.z.loeschen(id); err != nil {
				fail(w, 500, err.Error())
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "beschreibung": beschreibung})
		case "klasse-einspielen":
			summe := sha256.Sum256([]byte(req.Inhalt))
			if k.Hash == "" || !hmac.Equal([]byte(k.Hash), []byte(hex.EncodeToString(summe[:]))) {
				fail(w, 403, "Ungültige Anfrage.")
				return
			}
			roh, err := base64.StdEncoding.DecodeString(req.Inhalt)
			var dateien map[string]string
			if err != nil || json.Unmarshal(roh, &dateien) != nil {
				fail(w, 400, "Ungültiger Inhalt.")
				return
			}
			var daten []byte
			for name, b64 := range dateien {
				if name != id+".json" {
					fail(w, 400, "Ungültiger Inhalt.")
					return
				}
				if daten, err = base64.StdEncoding.DecodeString(b64); err != nil {
					fail(w, 400, "Ungültiger Inhalt.")
					return
				}
			}
			if err := srv.z.einspielen(k.Klassen[0], daten); err != nil {
				fail(w, 400, err.Error())
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true})
		default:
			fail(w, 403, "Ungültige Anfrage.")
		}
	})

	// Eigene Aufgabe in eine andere Klasse kopieren (gleiche ID: dort ersetzt)
	mux.HandleFunc("POST /api/teacher/custom-copy", func(w http.ResponseWriter, r *http.Request) {
		if !srv.isTeacher(r) {
			fail(w, 401, "Bitte als Lehrkraft anmelden.")
			return
		}
		if srv.z == nil {
			fail(w, 404, "Ohne Schulapp-Zentrale gibt es nur eine Liste eigener Aufgaben.")
			return
		}
		s := srv.storeFor(w, r)
		if s == nil {
			return
		}
		var req struct{ ID, To string }
		if err := readBody(r, &req); err != nil || req.ID == "" {
			fail(w, 400, "Ungültige Anfrage.")
			return
		}
		sz := srv.sitzung(bearer(r))
		c, ok := sz.darf(srv.z, req.To)
		if !ok {
			fail(w, 403, "Auf diese Klasse hast du keinen Zugriff.")
			return
		}
		ziel, err := srv.z.oeffnen(c)
		if err != nil {
			fail(w, 500, err.Error())
			return
		}
		if ziel == s {
			fail(w, 400, "Die Aufgabe ist schon in dieser Klasse.")
			return
		}
		var aufgabe json.RawMessage
		s.mu.Lock()
		for _, raw := range s.CustomTasks {
			if id, _ := customTaskID(raw); id == req.ID {
				aufgabe = append(json.RawMessage(nil), raw...)
			}
		}
		s.mu.Unlock()
		if aufgabe == nil {
			fail(w, 404, "Diese Aufgabe gibt es nicht mehr.")
			return
		}
		ziel.mu.Lock()
		defer ziel.mu.Unlock()
		for i, raw := range ziel.CustomTasks {
			if id, _ := customTaskID(raw); id == req.ID {
				ziel.CustomTasks[i] = aufgabe
				ziel.saveLocked()
				writeJSON(w, 200, map[string]any{"ok": true, "replaced": true})
				return
			}
		}
		if len(ziel.CustomTasks) >= maxCustomTasks {
			fail(w, 400, fmt.Sprintf("In %s sind schon %d eigene Aufgaben.", c.Name, maxCustomTasks))
			return
		}
		ziel.CustomTasks = append(ziel.CustomTasks, aufgabe)
		ziel.saveLocked()
		writeJSON(w, 200, map[string]any{"ok": true})
	})
}
