import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

// Firestore emulator helpers for tests that need real Firestore semantics
// (transactions, contention, security rules). They are used only when
// FIRESTORE_EMULATOR_HOST is set, which `firebase emulators:exec` does in the
// emulator CI job. A "demo-" project id keeps the SDKs from ever reaching a
// real Google project.

export const EMULATOR_PROJECT_ID = 'demo-paceflow';
const APP_NAME = 'paceflow-emulator-tests';

export function isFirestoreEmulatorConfigured(): boolean {
  return Boolean(process.env.FIRESTORE_EMULATOR_HOST?.trim());
}

/** host and port of the running emulator, e.g. { host: '127.0.0.1', port: 8080 }. */
export function firestoreEmulatorAddress(): { host: string; port: number } {
  const value = process.env.FIRESTORE_EMULATOR_HOST?.trim();
  if (!value) throw new Error('FIRESTORE_EMULATOR_HOST is not set.');
  const separator = value.lastIndexOf(':');
  return { host: value.slice(0, separator), port: Number(value.slice(separator + 1)) };
}

function emulatorApp(): App {
  if (!isFirestoreEmulatorConfigured()) {
    throw new Error('Refusing to open Firestore: FIRESTORE_EMULATOR_HOST is not set.');
  }
  return getApps().find((app) => app.name === APP_NAME) ?? initializeApp({ projectId: EMULATOR_PROJECT_ID }, APP_NAME);
}

let databaseCounter = 0;

/** A Firestore Admin client on a fresh, empty emulator database. */
export function emulatorFirestore(): Firestore {
  databaseCounter += 1;
  return getFirestore(emulatorApp(), `test-${process.pid}-${databaseCounter}`);
}
