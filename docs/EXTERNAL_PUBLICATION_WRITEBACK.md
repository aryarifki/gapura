# Write-back publikasi eksternal

Endpoint ini mencatat publikasi yang **sudah terjadi di luar kontainer
Gapura**, misalnya publisher VM menerbitkan carousel yang sama ke Instagram
dan Facebook ketika jalur Meta kontainer gagal. Endpoint hanya
merekonsiliasi database; ia tidak memanggil Meta, tidak menjalankan
`publish-now`, dan tidak menerbitkan ulang konten.

## Endpoint

`POST /api/drafts/:id/external-publication`

Header wajib:

```http
X-Gapura-Intake-Token: <token intake>
Content-Type: application/json
```

Berbeda dengan guard intake Studio, endpoint mesin ini fail-closed:
token belum dikonfigurasi menghasilkan `503`, token hilang/salah
menghasilkan `401`, dan header `Origin` tidak menggantikan token.

Body:

```json
{
  "expected_revision": "<revision dari GET /api/drafts/:id>",
  "targets": {
    "instagram": {
      "permalink": "https://www.instagram.com/p/ABC123/",
      "published_at": "2026-12-14T14:41:10.000Z"
    },
    "facebook": {
      "permalink": "https://facebook.com/100000000000000/posts/pfbidABC123/",
      "published_at": "2026-12-14T14:42:12.000Z"
    }
  }
}
```

`threads` boleh disertakan dengan bentuk yang sama bila memang sudah
terbit di luar kontainer. `published_at` opsional; bila tidak diisi,
server memakai waktu write-back.

## Aturan keselamatan

- `expected_revision` wajib cocok dengan hash konten draf saat ini.
- Platform hanya `instagram`, `facebook`, atau `threads`.
- Permalink wajib HTTPS pada host resmi platform, tanpa kredensial,
  port khusus, query, atau fragment.
- Target platform harus sudah terkonfigurasi pada `publication_targets`;
  endpoint tidak mengarang `account_id`.
- Target `publishing` atau `unknown` ditolak untuk rekonsiliasi manual.
- Permalink berbeda untuk target yang sudah `published` menghasilkan
  `409` tanpa perubahan.
- Pengulangan payload identik adalah no-op idempoten dan tidak menambah
  audit log.
- Satu platform dapat dicatat sendiri; draf belum menjadi `published`.
- Bila Instagram dan Facebook sama-sama tercatat `published`, draf
  menjadi `published`, `needs_review` dimatikan, dan jadwal pending
  menjadi `success`. Threads tidak wajib untuk transisi ini.
- Perubahan nyata dicatat di `audit_log` sebagai
  `external_publication_recorded` oleh actor `claude_intake`.
