'use client';

export default function ErrorPage({ reset }: { reset: () => void }) {
  return <main className="dn-auth-wrap" id="dn-main"><div className="dn-auth-card" style={{ textAlign: 'center' }} role="alert">
    <h1>Something went wrong</h1>
    <p className="dn-sub">This screen could not be shown. Nothing you submitted was changed by this error. Try again, and if it keeps happening, check the current status of your work before repeating an action.</p>
    <div><button type="button" className="dn-btn dn-btn-primary" onClick={reset}>Try again</button></div>
  </div></main>;
}
