import Link from 'next/link';

export default function NotFound() {
  return <main className="dn-auth-wrap" id="dn-main"><div className="dn-auth-card" style={{ textAlign: 'center' }}>
    <p className="dn-eyebrow" style={{ margin: 0 }}>Page not found</p>
    <h1>We could not find that page</h1>
    <p className="dn-sub">The link may be out of date. If you work at Dinodia, the staff portal is the best place to start.</p>
    <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
      <Link className="dn-btn dn-btn-primary" href="/installer">Open the staff portal</Link>
      <Link className="dn-btn" href="/">Go to the home page</Link>
    </div>
  </div></main>;
}
