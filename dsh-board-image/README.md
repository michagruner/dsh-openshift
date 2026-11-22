# `dsh-board-image` — DSH board-work image + corporate-styled portal

What this delivers, requirement by requirement — **mostly with DSH's own
shipped features**; we only added the office toolchain and a landing page.

| Requirement | Ships via | Where |
|---|---|---|
| Most recent DSH | pinned `ARG DSH_VERSION` (check the npm registry once per release train, then pin — reproducible fleet) | `Dockerfile` |
| **Polished board-level presentations** | DSH's own **office skills** (office, office-pptx, office-docx, office-xlsx) create/edit/verify decks with python-pptx; **LibreOffice + metric-compatible fonts** (Carlito/Calibri, Caladea/Cambria, Liberation/Arial) let the agent render slides in-container and *check* them visually before handover; finished decks are delivered as files (deliverables) | image toolchain |
| **Day-to-day tasks** | DSH native — ask the agent: to-dos, **scheduled reminders** ("daily at 8:00 …"), goals, and (for agent teams) the shared task board. The portal page's "Aufgaben" tile explains this; no separate task system was added | DSH itself |
| **File exchange** | DSH web native: **browser file uploads** into sessions with staged receipts (`dsh-client-file-upload` — drag into the chat, cited by the next prompt), the **workspace file browser** (`dsh-client-ui-sidebar-files` — files page, tree, search), and **deliverables** for downloading results | DSH web UI |

Deliberately **not** added: a separate file-manager plugin (DSH's sidebar
files page + uploads + deliverables already cover upload/browse/download —
avoid redundant attack surface, per HARDENING A-principle), and a separate
task app (a second task store would fight DSH's own todos/schedules).

## Pieces

- `dsh-board-image/Dockerfile` — node 22 + pinned DSH + python office toolchain
  + LibreOffice + fonts + git; entrypoint shared with `dsh-image/`
  (loopback dsh + idler). Build from the repo root so the COPY path resolves:
  `podman build -f dsh-board-image/Dockerfile -t registry.example.com/dsh/dsh-board:<ver> .`
- `brand-web/index.html` + `brand.css` — corporate-styled landing page (dark blue
  on white, quiet tiles): "Workspace öffnen" deep-links to `/dsh`; the
  Aufgaben/Dateien tiles document how those work in DSH.
- `portal-image.Dockerfile` — portal image including the static page;
  `portal.py` serves it at `/portal` (`BRAND_WEB_DIR`) and redirects
  logged-in users there.

## ⚖️ Legal note (read before rollout)

The styling is *inspired by* a referenced corporate design (color palette,
typography feel, layout patterns) and deliberately contains **no third-party
logo, wordmark, or name** — those are protected trademarks. Use only marks
you own or have licensed; anything closer to the referenced identity needs
the mark owner's approval. The page carries this note as an HTML comment too.

- **Slim image**: drop the `libreoffice*` packages — decks still get
  *created* (python-pptx) and structure-checked, but the agent cannot render
  slides to images for visual self-checking. Recommend keeping LibreOffice
  for board-grade output.
- **Model choice matters**: pick an image-capable model for slide work
  (provider `input: [text, image]`) so render checks can come back as images.
- The office skills are part of DSH's shipped skill catalog — nothing to
  install; the container just supplies the interpreters/libraries they call.
- All outbound traffic still exits only via Kong (unchanged design); the
  office toolchain is local, so no new egress requirements appear.
