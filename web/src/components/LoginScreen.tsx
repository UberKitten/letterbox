import { getLoginUrl } from "../api";

export default function LoginScreen() {
  return (
    <div class="login-screen">
      <div class="login-card">
        <h1 class="login-title">Letterbox</h1>
        <p class="login-tagline">
          A focused reader for your email newsletters.
        </p>
        <p class="login-subtitle">
          Outlook is great for scanning and triage. Letterbox is for when you're
          bored and actually want to read — one post at a time, no inbox noise.
        </p>

        <a href={getLoginUrl()} class="login-btn">
          Sign in with Microsoft
        </a>

        <p class="login-accounts">
          Works with <strong>Microsoft 365</strong> work or school accounts and
          personal <strong>Outlook.com</strong>, <strong>Hotmail</strong>, or{" "}
          <strong>Live</strong> accounts. Doesn't work with Gmail, Yahoo, iCloud,
          or other providers.
        </p>

        <a
          href="https://github.com/UberKitten/letterbox"
          target="_blank"
          rel="noopener noreferrer"
          class="login-repo"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
          </svg>
          <span>UberKitten/letterbox</span>
        </a>
      </div>
    </div>
  );
}
