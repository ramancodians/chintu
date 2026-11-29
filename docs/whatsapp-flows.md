# WhatsApp Flows

The Chintu Flow service uses the business owner's active Meta WhatsApp Cloud connection. The connection needs `whatsapp_business_management` access and a WhatsApp Business account dedicated to the Chintu business. Flows are scoped to that account, and the service checks ownership before accepting a Flow ID. [Meta Cloud Flows API](https://www.postman.com/meta/whatsapp-business-platform/request/30jvxag/create-flow)

## Design a Flow

Import `flow`, `screen`, `ui`, `action`, `field`, and `data` from `@chintu/core/whatsapp-flow-ui`. The builders compose native WhatsApp screens from inputs, choices, text, media, navigation, and conditional blocks. `metaComponent` accepts additional official component types and properties. The library emits Flow JSON 7.3 by default. Meta validates the full document and the component limits on upload. [Flow JSON](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/flowjson) · [Components](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/components) · [Version changelog](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/changelog)

Generate a two-screen appointment request from the repository root.

```sh
bun --no-env-file packages/core/examples/whatsapp-appointment-flow.ts
```

The example uses a date picker, conditional help text, and a review screen. Use the generated JSON as the asset body. Its date is a request input. Availability confirmation belongs to the operator or a data endpoint.

## Build a reusable form

Define fields with `defineForm` from `@chintu/core/form-definition`. Use stable field and option IDs so the same definition can drive WhatsApp and voice. Short text, email, phone, long text, whole numbers, dates, single choices, multiple choices and opt-ins map to native WhatsApp controls. Add `visibleWhen` to show a field when an earlier single-choice field matches an option or an earlier opt-in is checked.

Run the intake example to generate a one-screen Flow with a follow-up question and runtime location choices.

```sh
bun --no-env-file packages/core/examples/whatsapp-intake-form.ts
```

`compileWhatsAppForm` from `@chintu/core/whatsapp-flow-form` produces the JSON for the existing draft upload route. For a form that uses a named choice source, pass its runtime options through `whatsappFormLaunchData` and use the result as `flow_action_payload.data` with `flow_action_payload.screen` set to `FORM`. Preview choices are used by the builder only. Forms with static choices launch without extra data. [Meta Flow JSON and actions](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/flowjson) · [Meta components](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/components)

The footer sends field IDs and answers in a Flow completion. `validateFormAnswers` normalizes the answers, ignores fields hidden by the current answers and checks required fields and current options. Pass the trusted option lists used for that session. Form session storage, message sending and voice execution are described in the [cross-channel intake plan](plans/2026-11-29-chintu-voice-form-intake.md).

## Manage a Flow

Use the owner's normal Chintu `Authorization: Bearer` session token. Routes below are relative to `/api/messages/whatsapp/meta/flows`. Send JSON bodies where shown.

| Method and path           | Operation                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                   | List Flows. `limit` and `after` control pagination. Pass the returned `nextCursor` as the next `after`.                          |
| `POST /`                  | Create a draft with `name` and `categories`. Optional `clone_flow_id` copies an existing Flow that belongs to the same account.  |
| `GET /:flowId`            | Read Flow status, metadata and validation details.                                                                               |
| `PATCH /:flowId`          | Update the name, categories or HTTPS `endpoint_uri`.                                                                             |
| `PUT /:flowId/json`       | Upload the Flow JSON document directly. Chintu converts it to Meta's multipart format. Read `validation_errors` in the response. |
| `GET /:flowId/preview`    | Retrieve the current temporary preview URL and expiration.                                                                       |
| `POST /:flowId/publish`   | Publish the Flow in Meta.                                                                                                        |
| `POST /:flowId/deprecate` | Deprecate the Flow in Meta.                                                                                                      |
| `DELETE /:flowId`         | Delete a Flow when its provider status permits deletion.                                                                         |

Draft creation, asset validation, preview and publishing are separate actions. Meta enforces whether a Flow's current status allows a requested operation. [Update Flow JSON](https://www.postman.com/meta/whatsapp-business-platform/documentation/y5swede/moved-whatsapp-flows-api?entity=request-24926895-0dc96ddf-875b-42dd-9ce9-5ab0393e9ee7) · [Preview](https://www.postman.com/meta/whatsapp-business-platform/request/t3iym29/get-preview-url)

## Connect dynamic data

For live data, use `action.dataExchange` and pass `endpoint.routing` to `flow`. This generates a routing model and Data API 4.0 metadata. Configure a dedicated HTTPS endpoint with Meta's request verification and response encryption, and register the public key for the Meta phone number. Set the configured URL on the Flow as `endpoint_uri`. The appointment example runs without a data endpoint. [Flow endpoint guide](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/implementingyourflowendpoint) · [Data API 4.0](https://developers.facebook.com/documentation/business-messaging/whatsapp/flows/changelog/)
