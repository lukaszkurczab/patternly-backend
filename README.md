# Patternly Backend

The API behind [Patternly](https://github.com/lukaszkurczab/gcp-ace-trainer), a mobile app for practising technical interviews and cloud certifications.

It owns identity, account data, progress sync, Premium access and the versions of downloadable content. It does not choose questions or run a session: the learning engine lives in the app, so practice works offline.

Built with Fastify, TypeScript, Zod, Firestore and Firebase Authentication. Runs in Docker.

## Development

Requires Node.js 22 or newer, and Java for the Firebase emulators.

    npm ci
    npm run typecheck
    npm run lint
    npm run test:emulator

Detailed documentation is kept in a private vault.
