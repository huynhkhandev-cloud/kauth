import { PromotionBanner } from '@/features/billing/PromotionBanner.tsx'
import type { Catalog, LocalText } from '@/features/billing/types.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { IconArrowRight, IconMail, IconSmartphone } from '@/shared/ui/Icons.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { ThemeLocaleControls } from '@/shared/ui/ThemeLocaleControls.tsx'
import { publicLinks, type PublicContact } from './pages.ts'
import { PricingCatalog } from './PricingCatalog.tsx'
import './public-info.css'

interface Article {
  catalog?: Catalog
  page: { title: LocalText; description: LocalText }
  policyVersion: string | null
  contact: PublicContact | null
  sections: { heading: LocalText; paragraphs: LocalText[] }[]
}

export default function PublicArticlePage({ path }: { path: string }) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const result = useApiResource<Article>('/public/seo/page?path=' + encodeURIComponent(path))
  const article = result.data
  const info = article?.contact
  const label = publicLinks.find(([href]) => href === path)

  return (
    <div className="public-info">
      <div className="info-header-bar">
        <header className="info-header">
          <Link to="/" className="auth-brand">
            <span className="brand-mark">K</span> KWork
          </Link>
          <nav aria-label={vi ? 'Điều hướng chính' : 'Primary navigation'}>
            <Link
              className="info-header-link"
              to="/features"
              aria-current={path === '/features' ? 'page' : undefined}
            >
              {vi ? 'Tính năng' : 'Features'}
            </Link>
            <Link
              className="info-header-link"
              to="/pricing"
              aria-current={path === '/pricing' ? 'page' : undefined}
            >
              {vi ? 'Bảng giá' : 'Pricing'}
            </Link>
            <Link
              className="info-header-link"
              to="/guides/oidc"
              aria-current={path === '/guides/oidc' ? 'page' : undefined}
            >
              {vi ? 'Tài liệu OIDC' : 'OIDC Guide'}
            </Link>
            <Link
              className="info-header-link"
              to="/contact"
              aria-current={path === '/contact' ? 'page' : undefined}
            >
              {vi ? 'Liên hệ' : 'Contact'}
            </Link>
            <Link className="btn btn--primary btn--sm" to="/login">
              {vi ? 'Đăng nhập' : 'Sign in'}
            </Link>
          </nav>
          <ThemeLocaleControls />
        </header>
      </div>

      <div className="info-layout">
        <aside>
          <nav aria-label={vi ? 'Tài liệu KWork' : 'KWork resources'}>
            <div className="info-aside-title">{vi ? 'Tài liệu & Chính sách' : 'Resources & Policies'}</div>
            {publicLinks.map(([href, a, b]) => (
              <Link key={href} to={href} aria-current={href === path ? 'page' : undefined}>
                {vi ? a : b}
              </Link>
            ))}
          </nav>
        </aside>

        <main className="info-main">
          {path === '/pricing' && <PromotionBanner placement="pricing" />}

          <header className="info-hero">
            <div className="ws-actions">
              <span className="ws-eyebrow">KWork Account · K-SSO</span>
              {article?.policyVersion && (
                <span className="badge mono">
                  {vi ? 'Phiên bản ' : 'Version '}
                  {article.policyVersion}
                </span>
              )}
            </div>
            <h1>{label?.[vi ? 1 : 2] ?? article?.page.title[locale]}</h1>
            {article && <p className="info-intro">{article.page.description[locale]}</p>}
          </header>

          <RequestState pending={!article && result.pending} error={result.error} retry={result.reload} />

          {article && (
            <>
              {path === '/pricing' && article.catalog ? (
                <PricingCatalog catalog={article.catalog} />
              ) : (
                <article className="info-article-card">
                  {article.sections.map((section) => (
                    <section key={section.heading.en} className="info-article-section">
                      <h2>{section.heading[locale]}</h2>
                      {section.paragraphs.map((p, i) => (
                        <p key={i}>{p[locale]}</p>
                      ))}
                    </section>
                  ))}
                </article>
              )}

              {info && (
                <section className="info-contact-card">
                  <h2>{vi ? 'Thông tin liên hệ chính thức' : 'Official contact details'}</h2>
                  {info.status === 'unconfigured' ? (
                    <p className="hint">
                      {vi
                        ? 'Thông tin liên hệ thương mại chưa được công bố.'
                        : 'Commercial contact details have not been published yet.'}
                    </p>
                  ) : (
                    <address>
                      <strong>{info.business.legalName || info.business.displayName}</strong>
                      {info.business.address && <div className="hint">{info.business.address}</div>}
                      {info.business.taxId && (
                        <div className="hint mono">
                          {vi ? 'Mã số thuế: ' : 'Tax ID: '}
                          {info.business.taxId}
                        </div>
                      )}
                      {info.support.hours[locale] && (
                        <div className="hint">
                          {info.support.hours[locale]} · {info.support.timeZone}
                        </div>
                      )}
                      <div className="info-contact-links">
                        {info.support.email && (
                          <a className="btn btn--secondary btn--sm" href={'mailto:' + info.support.email}>
                            <IconMail size={14} />
                            <span>{info.support.email}</span>
                          </a>
                        )}
                        {info.support.phoneE164 && (
                          <a className="btn btn--secondary btn--sm" href={'tel:' + info.support.phoneE164}>
                            <IconSmartphone size={14} />
                            <span>{info.support.phoneDisplay}</span>
                          </a>
                        )}
                      </div>
                    </address>
                  )}
                </section>
              )}

              <div className="info-links">
                {path === '/guides/oidc' || path === '/features' ? (
                  <Link className="btn btn--primary" to="/account/applications">
                    <span>{vi ? 'Mở quản lý ứng dụng' : 'Manage applications'}</span>
                    <IconArrowRight size={14} />
                  </Link>
                ) : (
                  path !== '/contact' && (
                    <Link
                      className="btn btn--primary"
                      to={path === '/policies/wallet' ? '/account/wallet' : '/account/billing'}
                    >
                      <span>{vi ? 'Mở tài khoản thanh toán' : 'Open billing account'}</span>
                      <IconArrowRight size={14} />
                    </Link>
                  )
                )}
                {path !== '/contact' && (
                  <Link className="btn btn--secondary" to="/contact">
                    {vi ? 'Liên hệ hỗ trợ' : 'Contact support'}
                  </Link>
                )}
              </div>
            </>
          )}
        </main>
      </div>

      <footer className="info-footer">
        <div className="info-footer-inner">
          <span>KWork Account (K-SSO) · OpenID Connect 1.0 &amp; Enterprise IAM</span>
          <div className="info-footer-links">
            <Link to="/pricing">{vi ? 'Bảng giá' : 'Pricing'}</Link>
            <Link to="/policies/purchase">{vi ? 'Chính sách mua hàng' : 'Purchase policy'}</Link>
            <Link to="/policies/refunds">{vi ? 'Chính sách hoàn tiền' : 'Refund policy'}</Link>
            <Link to="/policies/wallet">{vi ? 'Chính sách ví' : 'Wallet policy'}</Link>
            <Link to="/contact">{vi ? 'Liên hệ' : 'Contact'}</Link>
          </div>
        </div>
      </footer>
    </div>
  )
}
