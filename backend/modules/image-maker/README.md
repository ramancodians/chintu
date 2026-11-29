# image-maker

On-brand images with **Nano Banana 2.1** (`google/gemini-nano-banana-2.1`) via the OpenRouter Images API.
[Image generation contract](https://openrouter.ai/docs/guides/overview/multimodal/image-generation)

- **Brand kit.** Generation includes the business name, colors, tone, optional brand details, and the saved logo as an inline image reference. If the kit is missing, `BRAND_KIT_REQUIRED` returns the fields to collect and suggested business details. Save them with `save_brand_kit`.
- **Generation.** `makeImage` sends the prompt and brand brief with the selected aspect ratio and 1K or 2K resolution. The gallery stores the returned JPEG, PNG, or WebP bytes with the matching file extension.
- **Agent.** `runImageMakerAgent` uses the shared Chintu assistant and the `get_brand_kit` and `make_image` tools. It plans up to four images from a brief.
- **Credits.** Existing credit limits, cancellation, and idempotent replay apply. Supplier evidence uses OpenRouter's reported USD cost when available and the Nano Banana output estimate for delivered images otherwise.
- **Storage.** The brand kit, logo, and gallery live under `backend/data/images/<businessId>/`.

## HTTP

- Public: `GET /api/images/:businessId/:file` (random ids).
- Signed-in (`/api/image-maker`): `GET|PUT /brand-kit`, `GET|POST /images`, `DELETE /images/:id`,
  `POST /agent { brief, maxImages? }`.

## MCP (`mcp-tools.ts`)

`get_brand_kit`, `list_images` (`biz:website:read`); `save_brand_kit` (`biz:website:write`); `make_image`,
`run_image_maker` (`biz:ai:use` + `biz:website:write`).

## Env

Uses `OPENROUTER_API_KEY`. The Nano Banana image model is configured in `backend/config/ai-models.ts`. The agent loop's
reasoning LLM is the shared `modules/ai` model (DeepSeek v4.1 Flash via OpenRouter; offline mock without the key).
