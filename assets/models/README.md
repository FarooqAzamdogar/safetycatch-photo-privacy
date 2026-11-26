# Bundled model

| File | `blaze_face_short_range.tflite` |
|---|---|
| What | MediaPipe BlazeFace (short range) face detector, float16, 128×128 input |
| Author | Google (MediaPipe) |
| License | Apache License 2.0 (stated on the upstream model card: "LICENSED UNDER Apache License, Version 2.0") |
| Size | 229,746 bytes |
| SHA-256 | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` |
| Source | https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite (byte-identical copy also at https://huggingface.co/litert-community/MediaPipe-FaceDetector-BlazeFace-Short-Range) |
| Model card | "MediaPipe BlazeFace Model Card (Short Range)", Google, 2021-06-09 (PDF in the Hugging Face repository above) |
| Retrieved | 2026-11-26 |

The build (`scripts/build.ts`) checks the SHA-256 before copying the model into
`dist/app/models/`, and fails if it does not match.

Known limits from the model card: it is made for faces that are large in the
picture (face box at least about 20% of the image side, within about 2 m of the
camera), roll and pitch up to about 45 degrees, and returns at most about 10
faces. The app therefore also runs it on overlapping tiles of the picture, and
always tells people to check the result. The model card states that any form
of surveillance or identity recognition is out of scope; this app only uses it
to find areas to cover.
