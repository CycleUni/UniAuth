// Where the sign-in window opened by the step-up dialog (lib/stepup.ts) lands: tell the console, then close. The message carries nothing;
// the console asks the server who is signed in.
import "../i18n/runtime";
import { CONFIRMED } from "../lib/stepup";

const channel = new BroadcastChannel(CONFIRMED);
channel.postMessage(1);
channel.close();
window.close();
