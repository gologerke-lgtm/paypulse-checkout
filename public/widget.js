(function () {
  const scriptEl = document.currentScript;
  const baseUrl = scriptEl ? new URL(scriptEl.src).origin : window.location.origin;

  window.PayPulse = {
    open({ productSlug, email = '', phone = '' } = {}) {
      const existing = document.getElementById('paypulse-modal-overlay');
      if (existing) existing.remove();

      const overlay = document.createElement('div');
      overlay.id = 'paypulse-modal-overlay';
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.75);display:grid;place-items:center;z-index:99999;font-family:system-ui,sans-serif;';
      overlay.innerHTML = `
        <div style="background:#111827;color:#f8fafc;border:1px solid #374151;border-radius:16px;padding:1.5rem;width:92%;max-width:400px;box-shadow:0 25px 50px rgba(0,0,0,.5);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem;">
            <strong style="color:#10b981;">PayPulse Express Checkout</strong>
            <button id="pp-close" style="background:none;border:none;color:#9ca3af;font-size:1.25rem;cursor:pointer;">&times;</button>
          </div>
          <label style="display:block;font-size:.82rem;color:#9ca3af;margin-bottom:.25rem;">Email for License Key</label>
          <input id="pp-email" type="email" value="${email}" placeholder="buyer@example.co.ke" style="width:100%;padding:.65rem;border-radius:8px;border:1px solid #374151;background:#030712;color:#fff;margin-bottom:.75rem;" />
          <label style="display:block;font-size:.82rem;color:#9ca3af;margin-bottom:.25rem;">M-Pesa Phone (optional)</label>
          <input id="pp-phone" type="tel" value="${phone}" placeholder="+254712345678" style="width:100%;padding:.65rem;border-radius:8px;border:1px solid #374151;background:#030712;color:#fff;margin-bottom:1rem;" />
          <button id="pp-submit" style="width:100%;padding:.8rem;border:none;border-radius:8px;background:#10b981;color:#052e16;font-weight:800;cursor:pointer;">Continue to Payment &rarr;</button>
          <p id="pp-err" style="color:#f87171;font-size:.82rem;margin:.5rem 0 0;"></p>
        </div>
      `;
      document.body.appendChild(overlay);

      document.getElementById('pp-close').onclick = () => overlay.remove();
      document.getElementById('pp-submit').onclick = async () => {
        const buyerEmail = document.getElementById('pp-email').value.trim();
        const buyerPhone = document.getElementById('pp-phone').value.trim();
        const errEl = document.getElementById('pp-err');
        if (!buyerEmail) { errEl.textContent = 'Email is required'; return; }

        const res = await fetch(`${baseUrl}/api/checkout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ productSlug, email: buyerEmail, phone: buyerPhone })
        });
        const data = await res.json();
        if (!res.ok) { errEl.textContent = data.error || 'Checkout error'; return; }
        window.location.href = data.checkoutUrl;
      };
    }
  };
})();
