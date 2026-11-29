# LAPORAN LENGKAP INBOXPILOT — UNTUK BRAINSTORMING DENGAN CHATGPT

Dokumen ini adalah konteks lengkap proyek InboxPilot per 29 November 2026
~12:45 WITA. Tempelkan ke ChatGPT untuk brainstorming (Phase 6, demo,
strategi submission, mitigasi risiko). Semua fakta di bawah ini
terverifikasi dari kode, tes, dan pengujian live — bukan klaim.

---

## 1. Ringkasan eksekutif

- **Proyek:** InboxPilot — "Autonomous Inbox Operations Agent".
- **Hackathon:** Agentware (Hackathon Raptors), track **Inbox & Calendar**,
  tim solo: Fahriannor (fhria5).
- **Repo:** https://github.com/fhria5/inboxpilot (publik, lisensi MIT).
  Branch submission: `phase-5-2-branding-security` — **sudah live di
  GitHub** (remote head `002b400`, local HEAD `5f355a8`, 14 commit di
  atas `main` @ `cc9a0cd`).
- **Live demo:** https://inboxpilot.fahriannor07.workers.dev (Cloudflare
  Worker v29, mode sandbox).
- **Deadline:** 1 Desember 2026 02:00 WITA (= 30 Nov 18:00 UTC).
  Penjurian 30 Nov–10 Des, pemenang 11 Des. Total hadiah $2.100
  (1st $800, 2nd $400, 3rd $200, Best Kill Switch $100, Near Miss $600).
- **Status keseluruhan:** produk selesai dan terverifikasi end-to-end.
  Yang masih kurang hanya dua hal dari operator: (1) rekam video demo
  (2:57), (2) isi + submit form Agentware.
- **Skor rubrik:** Autonomy 30 / Usefulness 25 / Reliability 20 /
  Engineering 15 / Demo 10. Safety bonus +4 (guardrails, monitoring,
  kill switch, audit trail).

## 2. Apa itu InboxPilot

Agen email otonom yang mengubah email masuk menjadi tugas terstruktur,
merencanakan tindakan, mengeksekusi **hanya setelah disetujui manusia**,
lalu **memverifikasi hasilnya secara independen**. Tiga prinsip yang
tidak pernah dilanggar:

1. **Tidak pernah mengirim email otomatis** — hanya membuat draft
   (tidak ada `gmail.send` di seluruh codebase).
2. **Approval manusia wajib** untuk setiap write; approval terikat
   payload (hash), punya masa kedaluwarsa, dan sekali pakai.
3. **Verifikasi independen** — eksekusi tidak dianggap selesai hanya
   karena tool-nya bilang sukses; hasilnya dibaca balik dan
   dibandingkan (expected vs actual).

Alur kerja lengkap (juga urutan demo video): intro → Operations Center
→ klasifikasi email → ekstraksi tugas terstruktur → perencanaan agen →
evaluasi kebijakan → approval → eksekusi tool → verifikasi independen →
execution trace → audit trail → kontrol keamanan → kill switch →
monitoring reliabilitas.

Contoh nyata yang sudah jalan: email dari `lia@example.com`, subjek
"Meeting: Project sync", isi "Hi, can we meet tomorrow 15:00-16:00 to
sync on the project? Please confirm." → diklasifikasi
`meeting_request` (confidence 0.85, via Gemini) → diekstrak tanggal
2026-11-30, jam 15:00, durasi 60 menit → rencana: `calendar.check_
conflict` + `calendar.create_event` + `gmail.create_draft` → setelah
approve, dieksekusi → event kalender + draft balasan dibuat → keduanya
terverifikasi (expected == actual).

## 3. Arsitektur & stack

- **Cloudflare Workers + D1 + Gemini** saja (tidak ada server lain).
  Bahasa: TypeScript. Deploy: Wrangler.
- **Model:** Gemini `gemini-3.5-flash-lite` (default). Ada fallback
  deterministik (tanpa LLM) kalau Gemini gagal — ekstraksi dan
  klasifikasi tetap jalan.
- **Database:** D1 `inboxpilot-db`, migrasi 0001–0004. Tabel kunci:
  tasks, audit_log (hash-chain), security_events, executions,
  verifications, transitions, approvals.
- **Mode eksekusi:** `sandbox` (default, semua tool disimulasikan di
  dalam Worker) dan `live` (tool Google asli via OAuth). Mode live
  sudah dibuktikan sekali di Phase 3: satu event Kalender asli +
  satu draft Gmail asli, dibaca balik dan terverifikasi
  (terdokumentasi di `docs/AUDIT.md`).
- **Yang belum ada (jujur):** tidak ada inbox polling otomatis —
  ingest dilakukan manual/API. OAuth Google sudah tersambung, tapi
  callback-nya punya celah (lihat §6).
- **Dashboard:** `public/index.html` adalah source of truth;
  `src/dashboard.ts` di-generate otomatis dari situ. Ada login gate
  (token hanya di memori, tidak disimpan di browser).

## 4. Status sekarang (angka-angka)

- **Tes:** 112/112 lolos (unit 8, agent 12, execution 16,
  adversarial 24, audit 13, security 32, dashboard 7). TypeScript
  bersih (`tsc --noEmit` tanpa error).
- **Worker live v29:** health 200 `{ok, service inboxpilot, mode
  sandbox, admin_configured true}`. Deployment id
  `7d5ab0c5-90bc-46c8-9430-474160574bdc`.
- **Keamanan akses:** endpoint sensitif tanpa token → 401; token
  salah → 401 (fail-closed di semua mode, constant-time compare).
  ADMIN_TOKEN sudah terpasang di Worker (tidak pernah dirotasi,
  nilainya tidak dicatat di mana pun).
- **Metrik live (per 29 Nov 12:38 WITA):** 26 tasks (10 verified),
  29 aksi selesai, 0 unverified, 0 workflow error, security_events
  89, audit events 181 + 52 legacy.
- **Audit chain:** terverifikasi (`verified_with_legacy`, 129 entri
  dicek, 52 legacy, 0 masalah). Ekspor trace asli di `traces/
  audit-chain-2026-11-29.json` (100 entri terakhir, id 73–172,
  hash-linked, 40.229 byte).
- **Dokumen repo:** README, LICENSE (MIT), AGENT.md, SAFETY.md,
  .env.example (placeholder saja), .agentware.toml, docs/
  (SUBMISSION, DEMO, DEMO-PLAN-5.3, DEMO-RECORDING-CHECKLIST,
  SECURITY, SECURITY-REVIEW-5.3-B1/B2, OAUTH-HARDENING-DESIGN-5.4,
  SECURITY-EVENTS-RETENTION-5.4, PHASE-6-BACKLOG, AUDIT, GAP-AUDIT).
- **Secret scan:** bersih — tidak ada credential yang ter-commit.
- **Provenance (jujur, tertulis di README):** InboxPilot adalah
  reimplementasi baru di dalam window hackathon dari desain
  pra-kickoff "Inbox Sentinel" (repo terpisah `fhria5/inbox-sentinel`,
  BUKAN submission ini). Semua file source ditulis baru 28 Nov
  10:34 WITA ke atas, di dalam window 72 jam.

## 5. Bukti verifikasi (sudah dijalankan live)

### E2E penuh — 29 Nov 12:38 WITA, LOLOS SEMUA
Ingest (201) → agent-run READY (Gemini) → approve → execute
(completed, 3/3 langkah VERIFIED: cek konflik 34 ms, buat event
`evt_mx1cm53o` 453 ms, buat draft `draft_mx1cm5hb` 433 ms) → verify
true ("All side effects independently verified") → audit chain
verified → kill switch keduanya false → status akhir task `verified`.

### Kill switch — 29 Nov 12:43 WITA, LOLOS SEMUA
Dua scope diuji nyala-mati secara perilaku:
- Scope **execution** ON → execute ditolak 503 "kill switch active";
  OFF → execute jalan lagi. Saat ON, 3 task yang sedang berjalan
  ikut ter-pause; saat OFF, ketiganya ter-restore (2 task lama yang
  sudah berstatus planned kembali utuh).
- Scope **account** ON → ingest ditolak 503 "kill switch active
  (account)"; OFF → ingest 201 lagi.
- Keadaan akhir: kedua scope NONAKTIF, Worker sehat.
- Temuan menarik (bukan cacat kill switch): eksekusi pertama setelah
  restore menghasilkan `partial` karena `create_calendar_event`
  dengan benar menolak double booking — "Overlaps existing event
  'Meeting to sync on the project.' (2026-11-30T15:00–16:00)" — slot
  itu sudah dibooking E2E sebelumnya, jadi langkah draft di-skip.
  Uji ulang di slot kosong (30 Nov 17:00) → completed + verified.
  Ini bukti nyata sistem menolak double booking, bukan sekadar klaim.

### Keamanan lain yang sudah dibuktikan
- **B2 (auth-failure log flood) — DIPERBAIKI dan terverifikasi live:**
  sampling in-memory gagal di edge (isolate tidak persist antar
  request); diganti sampling berbasis D1 (kegagalan pertama per aksi
  per 10 menit dicatat, sisanya disupresi; worst case ~330 baris/hari
  untuk 23 aksi). Burst test live: 20 request tanpa auth → 0 baris
  security_events baru, semua 401.
- **Prompt injection:** 24 tes adversarial; konten injection parah
  membuat task dikarantina (rencana jadi clarification, tanpa tool).
- **Rate limit ingest + batas ukuran body** (429 / 413) aktif.
- **Satu keanehan klien:** Cloudflare error 1010 memblokir
  User-Agent default Python-urllib; script pengecekan memakai
  User-Agent sendiri. Tidak ada dampak produk.

## 6. Keamanan & risiko yang diketahui (jujur)

1. **B1 — OAuth state tidak divalidasi (CWE-352, Medium).** Callback
   `GET /api/oauth/google/callback` menerima `code` Google apa pun
   yang valid tanpa memeriksa `state` — rentan login CSRF / account-
   binding CSRF. Mitigasi yang berlaku: jangan pernah membuka link
   callback dari orang lain; event `oauth_connected` yang tidak
   dipicu operator = token diganti (ulangi flow). Desain perbaikan
   lengkap sudah ada (`docs/OAUTH-HARDENING-DESIGN-5.4.md`: state +
   cookie HttpOnly + tabel D1 `oauth_states`, sekali pakai, allowlist
   redirect, 10 tes) — **implementasi ditunda sampai submission
   aman** (backlog Phase 6).
2. **Tidak ada inbox polling otomatis.** Ingest manual/API. Jangan
   klaim sebaliknya di demo atau form.
3. **Mode default adalah sandbox.** Demo berjalan di sandbox store,
   bukan Gmail/Kalender live — ini dinyatakan jujur di form dan
   README. Bukti live ada di `docs/AUDIT.md` (satu E2E live Phase 3).
4. **Catatan kecil API:** field headline `kill_switch` di respons
   GET hanya mengikuti scope execution — saat account ON, headline
   tetap "0" padahal `account: true`. Field per-scope benar;
   dashboard harus membaca field per-scope.
5. **Retensi security_events:** rekomendasi 90 hari hot +
   export-then-prune (belum diimplementasikan); audit_log disimpan
   tanpa batas. Per 29 Nov 11:48: security_events 72 baris, audit
   172 + 52 legacy, tanpa index `created_at`.

## 7. Submission Agentware

- **Form:** https://tally.so/r/WJzRbk ("Submission | Agentware",
  dibaca langsung, read-only — tidak ada yang diisi/dicentang).
  Satu form per tim, batas 30 Nov 18:00 UTC. Boleh submit ulang
  sebelum freeze; yang dinilai pengiriman terakhir.
- **Jawaban yang sudah disiapkan (semua terverifikasi):**
  - Project name: InboxPilot
  - Contact email: fahriannor07@gmail.com (dikonfirmasi pemilik)
  - Team members: Fahriannor (fhria5), solo — sudah terdaftar di
    form registrasi (dikonfirmasi pemilik)
  - Track: **A. Inbox & Calendar** (pilihan radio A–F)
  - One-line pitch: "Autonomous AI agent that turns incoming emails
    into structured tasks, plans actions, executes approved
    workflows, and independently verifies results."
  - Public repository: https://github.com/fhria5/inboxpilot
  - Demo video: MASIH PENDING (belum ada video)
  - Live demo link: https://inboxpilot.fahriannor07.workers.dev
  - Models and main tools: "Gemini (gemini-3.5-flash-lite reasoning),
    Cloudflare Workers, Cloudflare D1, TypeScript, Wrangler"
  - Partner challenges: tidak ada yang berlaku (dikosongkan)
  - Partner tools you used: None
  - Anything the judges should know: "Sandbox mode is the default:
    the demo runs against the in-Worker sandbox store, not real
    Gmail/Calendar. Live Google OAuth + one live end-to-end run
    (real Calendar event + Gmail draft, read-back verified) are
    documented in docs/AUDIT.md. The agent never sends email —
    drafts only. Human approval is required for every write. Known
    residual risk: the Google OAuth callback has no state validation
    (CWE-352, Medium); documented in docs/SECURITY-REVIEW-5.3-B1.md
    with mitigations in force and a hardening design in
    docs/OAUTH-HARDENING-DESIGN-5.4.md. No Gmail inbox polling
    exists yet — ingest is manual/API. Traces: real audit-chain
    export in traces/ (latest 100 entries)."
  - Confirm (keempatnya benar dan bisa dicentang): "Every team member
    listed above registered for Agentware" ✓ / "All project code was
    written after kickoff (November 27, 18:00 UTC)" ✓ / "The repo is
    public under an OSI-approved licence, and contains no secrets" ✓
    / "We have read the rules in the brief" ✓
- **Status:** BELUM DI-SUBMIT. Tidak ada yang boleh di-submit
  sebelum branch ter-push (sudah) dan URL video demo ada (belum).

## 8. Yang masih pending (tugas pemilik)

1. Rekam video demo 2:57 (satu take, ikut
   `docs/DEMO-RECORDING-CHECKLIST.md`; masukkan ADMIN_TOKEN di luar
   frame sebelum merekam) → upload YouTube Public atau Unlisted
   (form menyatakan unlisted boleh) → kirim URL ke Muse.
2. Isi form di atas dengan jawaban §7, centang 4 Confirm, Submit
   sebelum 1 Des 02:00 WITA. Simpan screenshot bukti konfirmasi.
3. Hapus repo lama `fhria5/inbox-sentinel` (hanya setelah branch
   terverifikasi di GitHub — sudah terverifikasi).
4. (Opsional, pemilik) Bersihkan artefak tes live Phase 3: event
   Kalender "[TEST InboxPilot] Live check" 2026-11-29 15:00–15:30 +
   draft Gmail tes.

## 9. Brief brainstorming — pertanyaan untuk ChatGPT

Gunakan konteks di atas, lalu brainstorm hal-hal berikut:

1. **Phase 6 (setelah submission aman):** dari backlog 8 item di
   `docs/PHASE-6-BACKLOG.md` (implementasi OAuth state hardening,
   retensi security_events, perbaikan field headline kill_switch,
   dan item hardening lain) — urutan prioritas apa yang paling
   masuk akal, dan apa risiko masing-masing kalau dikerjakan
   sekarang vs nanti?
2. **Demo video 2:57:** naskah dan checklist sudah ada
   (`docs/DEMO-PLAN-5.3.md`, `docs/DEMO-RECORDING-CHECKLIST.md`).
   Bagaimana membuat 14 elemen demo itu terasa seperti satu cerita
   yang tidak bisa di-skip, bukan sekadar tur fitur? Hook 3 detik
   pertama apa yang paling kuat untuk juri yang menonton puluhan
   demo?
3. **Positioning vs kompetitor track Inbox & Calendar:** apa yang
   membuat InboxPilot berbeda dari agen email generik — verifikasi
   independen? approval yang terikat payload? kill switch dua scope
   dengan pause/restore? Bagaimana mengemas ketiganya dalam satu
   kalimat pitch yang lebih tajam dari yang sekarang?
4. **Pertanyaan juri:** pertanyaan tersulit apa yang mungkin
   ditanyakan juri tentang B1 (OAuth CSRF), tentang mode sandbox
   vs live, dan tentang tidak adanya inbox polling — dan jawaban
   jujur terbaik untuk masing-masing?
5. **Risiko submission:** apa saja yang bisa membuat submission
   didiskualifikasi atau dinilai rendah (mis. secret ter-commit —
   sudah bersih; repo branch vs main; demo melebihi 3 menit;
   klaim yang tidak terbukti)? Checklist pencegahan apa yang belum
   ada di laporan ini?
6. **Setelah hackathon (menang atau tidak):** proyek ini paling
   masuk akal dibawa ke mana — produk SaaS kecil? template
   open-source untuk tim? integrasi Gmail asli dengan polling?
   Fitur pertama apa yang membuktikan ada pengguna sungguhan?
7. **Perbaikan kecil berdampak besar:** dari catatan di §5–§6
   (field headline kill_switch, retensi log, index created_at,
   User-Agent 1010) — mana yang layak diperbaiki dalam satu jam
   dan mana yang harus ditahan sampai setelah freeze?

## 10. Lampiran — link & file kunci

- Repo: https://github.com/fhria5/inboxpilot
- Branch: https://github.com/fhria5/inboxpilot/tree/phase-5-2-branding-security
- Live: https://inboxpilot.fahriannor07.workers.dev
- Form: https://tally.so/r/WJzRbk
- Brief resmi: https://agentwarehack.com/brief/
- Discord: https://discord.gg/NG7Drqm2PT
- Laporan fase: `PHASE_5_3_REPORT.md`, `PHASE_5_4_REPORT.md`,
  `PHASE_5_5_REPORT.md`, `PHASE_5_6_REPORT.md` (laporan 5.6 berisi
  addendum push, E2E, dan kill switch)
- Script push branch (API GitHub, tanpa git credential):
  `scripts/gh_push_branch.py` — catatan: commit yang dibuat via
  API punya SHA baru (isi sama), jadi jangan pernah `git push` /
  `git pull` branch ini dari clone lokal; selalu pakai script itu.
