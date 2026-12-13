// Firebase Authentication client — VORTEX milestone: Google Sign-In only.
// Initializes the Firebase app and Auth, exposes sign-in / sign-out / token helpers.
// The Worker remains the authoritative authorization layer; this module only
// obtains ID tokens and reports auth state to the UI.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  getIdToken,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";

// Public Firebase client configuration (not a secret).
const firebaseConfig = {
  apiKey: "AIzaSyA2t771k4wu_4wkrpisxIc9NJP8VkdGDFQ",
  authDomain: "vortex-b335c.firebaseapp.com",
  projectId: "vortex-b335c",
  storageBucket: "vortex-b335c.firebasestorage.app",
  messagingSenderId: "596579433296",
  appId: "1:596579433296:web:ccbf0a7374e005ee854a55",
  measurementId: "G-P3K9B4QZ30",
};

// The only account authorized to use VORTEX. The Worker enforces this via
// ALLOWED_EMAILS; this frontend check is for UX only.
export const AUTHORIZED_EMAIL = "slimaneprs1@gmail.com";

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const provider = new GoogleAuthProvider();

// Sign in with Google in a popup window. Resolves with the user on success,
// rejects with a normalized error object on failure.
export async function signInWithGoogle() {
  const result = await signInWithPopup(auth, provider);
  return result.user;
}

// Sign out the current user.
export async function signOutUser() {
  await signOut(auth);
}

// Get a fresh ID token for the current user, or null if not signed in.
export async function getCurrentIdToken() {
  const user = auth.currentUser;
  if (!user) return null;
  return getIdToken(user);
}

// Subscribe to auth state changes. Callback receives { user, authorized } or null.
export function subscribeAuthState(callback) {
  return onAuthStateChanged(auth, (user) => {
    if (!user) {
      callback(null);
      return;
    }
    callback({
      user,
      authorized: user.email === AUTHORIZED_EMAIL,
      email: user.email ?? null,
      uid: user.uid,
    });
  });
}

// Get the current synchronous auth state (may be null during initialization).
export function currentAuthState() {
  const user = auth.currentUser;
  if (!user) return null;
  return {
    user,
    authorized: user.email === AUTHORIZED_EMAIL,
    email: user.email ?? null,
    uid: user.uid,
  };
}
