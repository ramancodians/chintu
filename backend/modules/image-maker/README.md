# image-maker

On-brand images with **Nano Banana** (`gemini-nano-banana-2.1`, Gemini API Interactions endpoint, paid tier only,
≈ $0.0336 per 1K image / $0.0504 per 2K).

- **Brand kit first.** Every image is generated from the business's brand kit: name, hex colors, tone (required),
  tagline, fonts, audience, style notes, things to avoid and an optional logo (sent as a reference image so it is
  reproduced faithfully). Without one, generation answers `BRAND_KIT_REQUIRED` with `fields` (what to ask the user)
  and `suggestions` from the business record — so MCP clients collect branding details and call `save_brand_kit`.
- **Generation** (`makeImage`): prompt + purpose + aspect ratio (1:1, 4:5, 9:16, 16:9, …) + size (1K/2K) → JPEG
  (the only output type the model accepts). The brand brief and "spell text exactly, never invent prices/offers" are
  appended to every prompt. Google's short error code is surfaced (e.g. `image_recitation`), never the body.
- **Agent** (`runImageMakerAgent`): a Google ADK run with tools `get_brand_kit`, `make_image`; plans up to 4 images
  from a brief, refuses (asks for branding) when no kit exists.
- **Storage**: `backend/data/images/<businessId>/` (`brand.json`, `logo.*`, `images/*`, `images.json`), gitignored.

## HTTP

- Public: `GET /api/images/:businessId/:file` (random ids).
- Signed-in (`/api/image-maker`): `GET|PUT /brand-kit`, `GET|POST /images`, `DELETE /images/:id`,
  `POST /agent { brief, maxImages? }`.

## MCP (`mcp-tools.ts`)

`get_brand_kit`, `list_images` (`biz:website:read`); `save_brand_kit` (`biz:website:write`); `make_image`,
`run_image_maker` (`biz:ai:use` + `biz:website:write`).

## Env

None of its own: uses `GEMINI_API_KEY` for synthesis. The agent loop's reasoning LLM is the shared `modules/ai`
model (DeepSeek v4.1 Flash via OpenRouter, `OPENROUTER_API_KEY`; offline mock without it).
