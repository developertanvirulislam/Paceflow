import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.acls',
  'https://www.googleapis.com/auth/calendar.acls.readonly',
  'https://www.googleapis.com/auth/calendar.app.created',
  'https://www.googleapis.com/auth/calendar.calendarlist',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.calendars',
  'https://www.googleapis.com/auth/calendar.calendars.readonly',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.events.freebusy',
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/calendar.events.owned.readonly',
  'https://www.googleapis.com/auth/calendar.events.public.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.settings.readonly',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/tasks.readonly',
] as const;

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });
for (const scope of SCOPES) {
  googleProvider.addScope(scope);
}

// Strictly in-memory OAuth access token cache (never persisted to localStorage/sessionStorage).
let cachedCalendarAccessToken: string | null = null;
const tokenListeners = new Set<(token: string | null) => void>();

function setCachedCalendarAccessToken(token: string | null) {
  cachedCalendarAccessToken = token;
  for (const listener of tokenListeners) {
    listener(token);
  }
}

onAuthStateChanged(auth, (user) => {
  if (!user) {
    setCachedCalendarAccessToken(null);
  }
});

export function subscribeCalendarAccessToken(listener: (token: string | null) => void): () => void {
  tokenListeners.add(listener);
  listener(cachedCalendarAccessToken);
  return () => {
    tokenListeners.delete(listener);
  };
}

export function getCalendarAccessToken(): string | null {
  return cachedCalendarAccessToken;
}

export function clearCalendarAccessToken(): void {
  setCachedCalendarAccessToken(null);
}

export async function signInWithGoogle() {
  const result = await signInWithPopup(auth, googleProvider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (credential?.accessToken) {
    setCachedCalendarAccessToken(credential.accessToken);
  }
  return result;
}

export async function connectGoogleCalendar(): Promise<string> {
  const provider = new GoogleAuthProvider();
  for (const scope of SCOPES) {
    provider.addScope(scope);
  }
  if (auth.currentUser?.email) {
    provider.setCustomParameters({
      login_hint: auth.currentUser.email,
      prompt: 'consent',
    });
  } else {
    provider.setCustomParameters({ prompt: 'consent' });
  }

  const result = auth.currentUser
    ? await reauthenticateWithPopup(auth.currentUser, provider)
    : await signInWithPopup(auth, provider);

  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (!credential?.accessToken) {
    throw new Error('Google Calendar authorization completed without an access token. Please try again.');
  }
  setCachedCalendarAccessToken(credential.accessToken);
  return credential.accessToken;
}

interface GoogleGisWindow {
  google?: {
    accounts?: {
      oauth2?: {
        initCodeClient: (config: {
          client_id: string;
          scope: string;
          ux_mode: 'popup';
          redirect_uri?: string;
          access_type?: 'offline';
          include_granted_scopes?: boolean;
          prompt?: string;
          hint?: string;
          callback: (response: { code?: string; error?: string; error_description?: string }) => void;
          error_callback?: (err: { type?: string; message?: string }) => void;
        }) => { requestCode: () => void };
      };
    };
  };
}

export async function requestGoogleOfflineAuthCode(
  explicitClientId?: string
): Promise<string> {
  const clientId = (explicitClientId || firebaseConfig.oAuthClientId || '').trim();
  const oauth2 = (window as unknown as GoogleGisWindow)?.google?.accounts?.oauth2;
  if (!clientId || !oauth2?.initCodeClient) {
    throw new Error('Google Identity Services code flow is unavailable in this browser.');
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Google authorization timed out. Please try again.'));
      }
    }, 120_000);

    const client = oauth2.initCodeClient({
      client_id: clientId,
      scope: SCOPES.join(' '),
      ux_mode: 'popup',
      redirect_uri: 'postmessage',
      access_type: 'offline',
      include_granted_scopes: true,
      prompt: 'consent',
      ...(auth.currentUser?.email ? { hint: auth.currentUser.email } : {}),
      callback: (resp) => {
        window.clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (resp.error) {
          reject(new Error(resp.error_description || resp.error || 'Google authorization failed.'));
          return;
        }
        if (!resp.code) {
          reject(new Error('Google authorization did not return an authorization code.'));
          return;
        }
        resolve(resp.code);
      },
      error_callback: (err) => {
        window.clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(new Error(err.message || err.type || 'Google popup authorization cancelled.'));
      },
    });
    client.requestCode();
  });
}

export async function signOutUser() {
  setCachedCalendarAccessToken(null);
  return signOut(auth);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      return false;
    }
    return true;
  }
}
