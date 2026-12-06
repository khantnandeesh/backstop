# Demo video

`demo.mjs` records the picture for the demo video: one continuous, real-time take of the live dashboard on Hedera testnet. It presses the same buttons a person would, waits for the agents and the chain, and shows a caption for each step. Nothing is sped up and no waits are cut.

A team member recorded the voice-over. For the submitted video the recording was cut into its lines, each line was placed at its step with FFmpeg, and the caption text was covered, so the picture carries no captions.

## Record it

Needs FFmpeg, Playwright with Chromium, and a running server (`npm start`) whose agents hold a few testnet HBAR.

```bash
npm install --no-save playwright && npx playwright install chromium
```

```bash
WEB_URL=http://localhost:4020 node video/demo.mjs
```

It writes `clip.mp4` (1920x1080), `captions.srt` and `script.txt` to `video/clips/backstop-demo/`. One take buys two policies and attempts one snipe, which costs about 1.3 testnet HBAR in premiums, x402 payments and gas.

## Credit

`rec.mjs` is the recorder from [claude-walkthrough-video](https://github.com/Hamza-Akhtar008/claude-walkthrough-video) by Hamza Akhtar, unmodified, under the MIT licence (`LICENSE-recorder`). Its text-to-speech and retiming steps are not used here.
