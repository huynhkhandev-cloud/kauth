import { PromotionBanner } from '@/features/billing/PromotionBanner.tsx'
import { useEffect, useState } from 'react'
import '@/shared/styles/landing.css'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { publicLinks, type PublicContact } from '@/features/public-info/pages.ts'
import { ROUTES } from '@/app/routes.ts'
import { OPEN_AI_CHAT_EVENT } from '@/features/ai/AiChatWidget.tsx'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { portalSignInUrl } from '@/platform/session/session.api.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useScrollReveal } from '@/shared/hooks/useScrollReveal.ts'
import { ThemeLocaleControls } from '@/shared/ui/ThemeLocaleControls.tsx'
import { formatInitials } from '@/shared/utils/format.ts'

export function HomePage() {
  const { t, locale } = useI18n()
  const { status, session, refresh, hasAnyAdminAccess } = useSession()
  const contact = useApiResource<PublicContact>('/public/settings/general').data
  const revealRef = useScrollReveal<HTMLDivElement>()
  const [scrolled, setScrolled] = useState(false)

  useEffect(() => {
    if (status === 'idle') {
      void refresh()
    }
  }, [status, refresh])

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 16)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  const signedInFull = status === 'authenticated' && session?.kind === 'full'
  const signedInRecovery = status === 'authenticated' && session?.kind === 'recovery'
  const showAdmin = signedInFull && hasAnyAdminAccess()

  return (
    <div ref={revealRef} className="lp-page">
      {/* Minimalist monochrome scroll progress hairline */}
      <div className="lp-scroll-track" aria-hidden="true">
        <div className="lp-scroll-bar" />
      </div>

      <div className="lp-content">
        {/* Sticky Monochrome Glass Navbar */}
        <div className={scrolled ? 'lp-nav-wrap lp-nav-wrap--scrolled' : 'lp-nav-wrap'}>
          <header className="lp-nav">
            <Link className="auth-brand topbar-brand" to={ROUTES.home}>
              <span className="brand-mark" aria-hidden="true">K</span>
              <span className="brand-name">{t('brandFull')}</span>
            </Link>

            <nav className="lp-nav-links" aria-label={t('brandFull')}>
              <Link to="/features">{locale === 'vi' ? 'Tính năng' : 'Features'}</Link>
              <Link to="/pricing">{locale === 'vi' ? 'Bảng giá' : 'Pricing'}</Link>
              <Link to="/guides/oidc">{locale === 'vi' ? 'Tài liệu OIDC' : 'OIDC Guide'}</Link>
              <a href="#faq">{t('navFaq')}</a>
              <Link to="/contact">{locale === 'vi' ? 'Liên hệ' : 'Contact'}</Link>
            </nav>

            <div className="lp-nav-right">
              <ThemeLocaleControls />
              {signedInFull && session ? (
                <>
                  <span className="user-chip" title={session.user.email}>
                    <span className="avatar" aria-hidden="true">
                      {formatInitials(session.user.name, session.user.email)}
                    </span>
                    <span className="user-chip-name">{session.user.name || session.user.email}</span>
                  </span>
                  <Link className="btn btn--primary btn--sm" to={ROUTES.account}>
                    {t('navMyAccount')}
                  </Link>
                </>
              ) : signedInRecovery ? (
                <Link className="btn btn--primary btn--sm" to={ROUTES.accountRecovery}>
                  {t('navCompleteRecovery')}
                </Link>
              ) : (
                <a className="btn btn--primary btn--sm" href={portalSignInUrl('account', false)}>
                  {t('navSignIn')}
                </a>
              )}
            </div>
          </header>
        </div>

        <main>
          <PromotionBanner placement="home" />
          {/* Editorial Hero + Unified Monochrome Workspace Stage */}
          <section className="lp-hero">
            <div className="lp-container">
              <div className="lp-hero-copy is-visible" data-reveal="">
                <span className="lp-eyebrow">{t('heroBadge')}</span>

                <h1 className="lp-h1">
                  {t('heroTitleLine1')}
                  <br />
                  <span className="lp-h1-muted">{t('heroTitleLine2')}</span>
                </h1>

                <p className="lp-lead">{t('heroLead')}</p>

                <div className="lp-actions">
                  {signedInFull ? (
                    <>
                      <Link className="btn btn--primary lp-btn-lg" to={ROUTES.account}>
                        {t('heroCtaAccount')}
                      </Link>
                      {showAdmin && (
                        <Link className="btn btn--secondary lp-btn-lg" to={ROUTES.internal}>
                          {t('heroCtaAdmin')}
                        </Link>
                      )}
                    </>
                  ) : signedInRecovery ? (
                    <Link className="btn btn--primary lp-btn-lg" to={ROUTES.accountRecovery}>
                      {t('navCompleteRecovery')}
                    </Link>
                  ) : (
                    <>
                      <a
                        className="btn btn--primary lp-btn-lg"
                        href={portalSignInUrl('account', false)}
                      >
                        {t('heroCtaSignIn')}
                      </a>
                      <a className="btn btn--secondary lp-btn-lg" href="#how-it-works">
                        {t('heroCtaExplore')}
                      </a>
                      <button
                        type="button"
                        className="btn btn--secondary lp-btn-lg"
                        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_AI_CHAT_EVENT))}
                      >
                        {locale === 'en' ? 'Ask AI Assistant' : 'Hỏi Trợ lý AI'}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Single Sculpted Monochrome Account Stage */}
              <div className="lp-stage" data-reveal="" aria-label={t('brandFull')}>
                <div className="lp-stage-bar">
                  <div className="lp-stage-user">
                    <span className="lp-stage-avatar" aria-hidden="true">
                      {t('previewInitials')}
                    </span>
                    <div>
                      <div className="lp-stage-name">{t('previewGreeting')}</div>
                      <div className="lp-stage-email">{t('previewEmail')}</div>
                    </div>
                  </div>
                  <span className="lp-status-pill">
                    <span className="lp-status-dot" aria-hidden="true" />
                    <span>{t('previewStatus')}</span>
                  </span>
                </div>

                <div className="lp-stage-grid">
                  <div className="lp-stage-col">
                    <p className="lp-col-kicker">{t('previewAppsTitle')}</p>
                    <div className="lp-stage-item">
                      <span className="lp-stage-item-title">{t('previewApp1')}</span>
                      <span className="lp-stage-item-meta">{t('previewApp1Sub')}</span>
                    </div>
                    <div className="lp-stage-item">
                      <span className="lp-stage-item-title">{t('previewApp2')}</span>
                      <span className="lp-stage-item-meta">{t('previewApp2Sub')}</span>
                    </div>
                  </div>

                  <div className="lp-stage-col">
                    <p className="lp-col-kicker">{t('previewSecTitle')}</p>
                    <span className="lp-stage-item-title">{t('previewSec1')}</span>
                    <span className="lp-stage-note">{t('previewSec2')}</span>
                  </div>

                  <div className="lp-stage-col">
                    <p className="lp-col-kicker">{t('previewDeviceTitle')}</p>
                    <span className="lp-stage-item-title">{t('previewDeviceValue')}</span>
                    <span className="lp-stage-note">{t('previewDeviceMeta')}</span>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Architectural 3-Pillar Hairline Strip */}
          <section className="lp-pillars" aria-label={t('navExperience')}>
            <div className="lp-container lp-pillars-grid">
              <div className="lp-pillar reveal-d1" data-reveal="">
                <span className="lp-num">01</span>
                <h2 className="lp-pillar-title">{t('pillar1Title')}</h2>
                <p className="lp-pillar-desc">{t('pillar1Desc')}</p>
              </div>
              <div className="lp-pillar reveal-d2" data-reveal="">
                <span className="lp-num">02</span>
                <h2 className="lp-pillar-title">{t('pillar2Title')}</h2>
                <p className="lp-pillar-desc">{t('pillar2Desc')}</p>
              </div>
              <div className="lp-pillar reveal-d3" data-reveal="">
                <span className="lp-num">03</span>
                <h2 className="lp-pillar-title">{t('pillar3Title')}</h2>
                <p className="lp-pillar-desc">{t('pillar3Desc')}</p>
              </div>
            </div>
          </section>

          {/* Asymmetric Monochrome Bento (4 curated items) */}
          <section id="overview" className="lp-section">
            <div className="lp-container">
              <div className="lp-section-head" data-reveal="">
                <span className="lp-kicker">{t('expKicker')}</span>
                <h2 className="lp-h2">{t('expTitle')}</h2>
                <p className="lp-section-desc">{t('expDesc')}</p>
              </div>

              <div className="lp-bento">
                <article className="lp-bento-card lp-bento-card--wide reveal-d1" data-reveal="">
                  <div className="lp-icon-frame" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
                      <polyline points="10 17 15 12 10 7" />
                      <line x1="15" y1="12" x2="3" y2="12" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="lp-card-title">{t('feat1Title')}</h3>
                    <p className="lp-card-body">{t('feat1Desc')}</p>
                  </div>
                </article>

                <article className="lp-bento-card lp-bento-card--narrow reveal-d2" data-reveal="">
                  <div className="lp-icon-frame" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="9" />
                      <path d="m9 12 2 2 4-4" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="lp-card-title">{t('feat2Title')}</h3>
                    <p className="lp-card-body">{t('feat2Desc')}</p>
                  </div>
                </article>

                <article className="lp-bento-card lp-bento-card--narrow reveal-d1" data-reveal="">
                  <div className="lp-icon-frame" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="7" height="7" rx="1.5" />
                      <rect x="14" y="3" width="7" height="7" rx="1.5" />
                      <rect x="3" y="14" width="7" height="7" rx="1.5" />
                      <rect x="14" y="14" width="7" height="7" rx="1.5" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="lp-card-title">{t('feat3Title')}</h3>
                    <p className="lp-card-body">{t('feat3Desc')}</p>
                  </div>
                </article>

                <article className="lp-bento-card lp-bento-card--wide reveal-d2" data-reveal="">
                  <div className="lp-icon-frame" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="lp-card-title">{t('feat4Title')}</h3>
                    <p className="lp-card-body">{t('feat4Desc')}</p>
                  </div>
                </article>
              </div>
            </div>
          </section>

          {/* Technical Standards & Protocol Capabilities */}
          <section id="standards" className="lp-section lp-section--bordered">
            <div className="lp-container">
              <div className="lp-section-head" data-reveal="">
                <span className="lp-kicker">{t('stdKicker')}</span>
                <h2 className="lp-h2">{t('stdTitle')}</h2>
                <p className="lp-section-desc">{t('stdDesc')}</p>
              </div>

              <div className="lp-std-grid">
                <article className="lp-std-card reveal-d1" data-reveal="">
                  <span className="lp-std-tag">{t('std1Tag')}</span>
                  <h3 className="lp-card-title">{t('std1Title')}</h3>
                  <p className="lp-card-body">{t('std1Desc')}</p>
                </article>
                <article className="lp-std-card reveal-d2" data-reveal="">
                  <span className="lp-std-tag">{t('std2Tag')}</span>
                  <h3 className="lp-card-title">{t('std2Title')}</h3>
                  <p className="lp-card-body">{t('std2Desc')}</p>
                </article>
                <article className="lp-std-card reveal-d1" data-reveal="">
                  <span className="lp-std-tag">{t('std3Tag')}</span>
                  <h3 className="lp-card-title">{t('std3Title')}</h3>
                  <p className="lp-card-body">{t('std3Desc')}</p>
                </article>
                <article className="lp-std-card reveal-d2" data-reveal="">
                  <span className="lp-std-tag">{t('std4Tag')}</span>
                  <h3 className="lp-card-title">{t('std4Title')}</h3>
                  <p className="lp-card-body">{t('std4Desc')}</p>
                </article>
              </div>
            </div>
          </section>

          {/* Editorial Split Timeline (3 Steps) */}
          <section id="how-it-works" className="lp-section lp-section--bordered">
            <div className="lp-container lp-split">
              <div className="lp-split-sticky" data-reveal="">
                <span className="lp-kicker">{t('stepsKicker')}</span>
                <h2 className="lp-h2">{t('stepsTitle')}</h2>
                <p className="lp-section-desc">{t('stepsDesc')}</p>
              </div>

              <ol className="lp-steps-list">
                <li className="lp-step-row reveal-d1" data-reveal="">
                  <span className="lp-step-index">01</span>
                  <div>
                    <h3 className="lp-card-title">{t('step1Title')}</h3>
                    <p className="lp-card-body">{t('step1Desc')}</p>
                  </div>
                </li>
                <li className="lp-step-row reveal-d2" data-reveal="">
                  <span className="lp-step-index">02</span>
                  <div>
                    <h3 className="lp-card-title">{t('step2Title')}</h3>
                    <p className="lp-card-body">{t('step2Desc')}</p>
                  </div>
                </li>
                <li className="lp-step-row reveal-d3" data-reveal="">
                  <span className="lp-step-index">03</span>
                  <div>
                    <h3 className="lp-card-title">{t('step3Title')}</h3>
                    <p className="lp-card-body">{t('step3Desc')}</p>
                  </div>
                </li>
              </ol>
            </div>
          </section>

          {/* Clean Split Quick-Access Directory */}
          <section id="quick-access" className="lp-section lp-section--bordered">
            <div className="lp-container">
              <div className="lp-section-head" data-reveal="">
                <span className="lp-kicker">{t('audienceKicker')}</span>
                <h2 className="lp-h2">{t('audienceTitle')}</h2>
                <p className="lp-section-desc">{t('audienceDesc')}</p>
              </div>

              <div className="lp-directory-grid">
                <div className="lp-directory-panel reveal-d1" data-reveal="">
                  <h3 className="lp-card-title">{t('memberTitle')}</h3>
                  <p className="lp-card-body">{t('memberDesc')}</p>
                  <ul className="lp-link-list">
                    <li className="lp-link-item">
                      <Link to={ROUTES.account}>
                        <span>{t('memberLink1')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                    <li className="lp-link-item">
                      <Link to={ROUTES.accountApplications}>
                        <span>{t('myApplications')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                    <li className="lp-link-item">
                      <Link to={ROUTES.accountSecurity}>
                        <span>{t('memberLink2')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                    <li className="lp-link-item">
                      <Link to={ROUTES.accountSessions}>
                        <span>{t('memberLink3')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                    <li className="lp-link-item">
                      <Link to={ROUTES.forgotPassword}>
                        <span>{t('memberLink4')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                  </ul>
                </div>

                <div className="lp-directory-panel reveal-d2" data-reveal="">
                  <h3 className="lp-card-title">{t('adminTitle')}</h3>
                  <p className="lp-card-body">{t('adminDesc')}</p>
                  <ul className="lp-link-list">
                    <li className="lp-link-item">
                      <Link to={ROUTES.internalUsers}>
                        <span>{t('adminLink1')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                    <li className="lp-link-item">
                      <Link to={ROUTES.internalClients}>
                        <span>{t('adminLink2')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                    <li className="lp-link-item">
                      <Link to={ROUTES.internalRecoveries}>
                        <span>{t('adminLink3')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                    <li className="lp-link-item">
                      <Link to={ROUTES.internalAudit}>
                        <span>{t('adminLink4')}</span>
                        <span className="lp-arrow" aria-hidden="true">→</span>
                      </Link>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </section>

          {/* Semantic FAQ Accordion (synced with FAQPage JSON-LD) */}
          <section id="faq" className="lp-section lp-section--bordered">
            <div className="lp-container lp-split">
              <div className="lp-split-sticky" data-reveal="">
                <span className="lp-kicker">{t('faqKicker')}</span>
                <h2 className="lp-h2">{t('faqTitle')}</h2>
                <p className="lp-section-desc">{t('faqDesc')}</p>
              </div>

              <div className="lp-faq-list" data-reveal="">
                <details className="lp-faq-item" open>
                  <summary className="lp-faq-q">
                    <span>{t('faq1Q')}</span>
                    <span className="lp-faq-plus" aria-hidden="true">+</span>
                  </summary>
                  <p className="lp-faq-a">{t('faq1A')}</p>
                </details>
                <details className="lp-faq-item">
                  <summary className="lp-faq-q">
                    <span>{t('faq2Q')}</span>
                    <span className="lp-faq-plus" aria-hidden="true">+</span>
                  </summary>
                  <p className="lp-faq-a">{t('faq2A')}</p>
                </details>
                <details className="lp-faq-item">
                  <summary className="lp-faq-q">
                    <span>{t('faq3Q')}</span>
                    <span className="lp-faq-plus" aria-hidden="true">+</span>
                  </summary>
                  <p className="lp-faq-a">{t('faq3A')}</p>
                </details>
                <details className="lp-faq-item">
                  <summary className="lp-faq-q">
                    <span>{t('faq4Q')}</span>
                    <span className="lp-faq-plus" aria-hidden="true">+</span>
                  </summary>
                  <p className="lp-faq-a">{t('faq4A')}</p>
                </details>
                <details className="lp-faq-item">
                  <summary className="lp-faq-q">
                    <span>{t('faq5Q')}</span>
                    <span className="lp-faq-plus" aria-hidden="true">+</span>
                  </summary>
                  <p className="lp-faq-a">{t('faq5A')}</p>
                </details>
                <details className="lp-faq-item">
                  <summary className="lp-faq-q">
                    <span>{t('faq6Q')}</span>
                    <span className="lp-faq-plus" aria-hidden="true">+</span>
                  </summary>
                  <p className="lp-faq-a">{t('faq6A')}</p>
                </details>
              </div>
            </div>
          </section>

          {/* High-Contrast Monochrome Closing CTA */}
          <section className="lp-cta-section">
            <div className="lp-container">
              <div className="lp-cta-banner" data-reveal="">
                <h2 className="lp-h2">{t('ctaTitle')}</h2>
                <p className="lp-section-desc">{t('ctaDesc')}</p>
                <div className="lp-actions">
                  {signedInFull ? (
                    <Link className="btn lp-cta-primary lp-btn-lg" to={ROUTES.account}>
                      {t('heroCtaAccount')}
                    </Link>
                  ) : (
                    <a
                      className="btn lp-cta-primary lp-btn-lg"
                      href={portalSignInUrl('account', false)}
                    >
                      {t('ctaButton')}
                    </a>
                  )}
                  <Link className="btn lp-cta-ghost lp-btn-lg" to={ROUTES.forgotPassword}>
                    {t('ctaForgot')}
                  </Link>
                </div>
              </div>
            </div>
          </section>
        </main>

        {/* Semantic Architectural Footer */}
        <footer className="lp-footer">
          <div className="lp-container">
            <div className="lp-footer-grid">
              <div className="lp-footer-brand">
                <div className="topbar-left">
                  <span className="brand-mark" aria-hidden="true">K</span>
                  <strong>{t('brandFull')}</strong>
                </div>
                <p className="lp-footer-desc">{t('footerDesc')}</p>
              </div>

              <div className="lp-footer-col">
                <p className="lp-col-kicker">{t('footerColExplore')}</p>
                <a href="#overview">{t('navExperience')}</a>
                <a href="#standards">{t('navStandards')}</a>
                <a href="#how-it-works">{t('navSteps')}</a>
                <a href="#faq">{t('navFaq')}</a>
              </div>

              <div className="lp-footer-col">
                <p className="lp-col-kicker">{t('footerColAccount')}</p>
                <Link to={ROUTES.login}>{t('navSignIn')}</Link>
                <Link to={ROUTES.account}>{t('navMyAccount')}</Link>
                <Link to={ROUTES.accountMcp}>{t('sidebarMcp')}</Link>
                <Link to={ROUTES.forgotPassword}>{t('navResetPassword')}</Link>
              </div>

              <div className="lp-footer-col">
                <p className="lp-col-kicker">{t('footerColProtocol')}</p>
                <a href="/oidc/.well-known/openid-configuration">{t('footerOidcDiscovery')}</a>
                <a href="/.well-known/oauth-protected-resource">{t('footerMcpMetadata')}</a>
                <a href="/sitemap.xml">{t('footerSitemap')}</a>
                <a href="/llms.txt">{t('footerLlms')}</a>
              </div>
            </div>

            <nav className="lp-footer-links" aria-label={locale === 'vi' ? 'Hướng dẫn và chính sách' : 'Guides and policies'}>{publicLinks.map(([href,a,b]) => <Link key={href} to={href}>{locale === 'vi' ? a : b}</Link>)}</nav>
            {contact?.status === 'published' && <address className="lp-footer-links">
              {contact.support.email && <a href={'mailto:' + contact.support.email}>{contact.support.email}</a>}
              {contact.support.phoneE164 && <a href={'tel:' + contact.support.phoneE164}>{contact.support.phoneDisplay}</a>}
              {contact.support.hours[locale] && <span>{contact.support.hours[locale]} · {contact.support.timeZone}</span>}
            </address>}
            <div className="lp-footer-inner">
              <span>{t('footerCopy')}</span>
              <div className="lp-footer-links">
                <Link to={ROUTES.internal}>{t('navAdmin')}</Link>
                <a href="/robots.txt">robots.txt</a>
              </div>
            </div>
          </div>
        </footer>
      </div>
    </div>
  )
}
