import { useEffect } from 'react'
import { isPublicArticle } from '@/features/public-info/pages.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { ROUTES } from '@/app/routes.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import {
  matchAccountApplicationId,
  matchInteractionUid,
  matchInternalClientId,
  matchInternalUserId,
  matchOrgRoute,
  useRouter,
} from '@/platform/router/router-context.ts'

interface SeoMeta {
  title: string
  description: string
  indexable: boolean
  canonicalPath?: string
}

function setMetaByName(name: string, content: string): void {
  let tag = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)
  if (!tag) {
    tag = document.createElement('meta')
    tag.name = name
    document.head.appendChild(tag)
  }
  tag.content = content
}

function setMetaByProperty(property: string, content: string): void {
  let tag = document.head.querySelector<HTMLMetaElement>(`meta[property="${property}"]`)
  if (!tag) {
    tag = document.createElement('meta')
    tag.setAttribute('property', property)
    document.head.appendChild(tag)
  }
  tag.content = content
}

function setCanonical(href: string): void {
  let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')
  if (!link) {
    link = document.createElement('link')
    link.rel = 'canonical'
    document.head.appendChild(link)
  }
  link.href = href
}

function resolveRouteSeo(path: string, vi: boolean): SeoMeta {
  if (path === ROUTES.home) {
    return vi
      ? {
          title: 'Tài khoản KWork (K-SSO) — Đăng nhập Một lần SSO, OIDC & Passkey',
          description:
            'Hệ thống Tài khoản tập trung KWork (K-SSO): đăng nhập một lần (SSO) chuẩn OpenID Connect 1.0, OAuth 2.1, Passkey/WebAuthn, bảo mật 2 lớp 2FA và MCP Server cho tổ chức.',
          indexable: true,
          canonicalPath: '/',
        }
      : {
          title: 'KWork Account (K-SSO) — Single Sign-On, OpenID Connect & Passkeys',
          description:
            'KWork Central Account (K-SSO): enterprise Single Sign-On (SSO) built on OpenID Connect 1.0, OAuth 2.1 PKCE, Passkey/WebAuthn, 2FA TOTP, and OAuth 2.1 MCP Server.',
          indexable: true,
          canonicalPath: '/',
        }
  }

  if (path === ROUTES.login) {
    return vi
      ? {
          title: 'Đăng nhập Tài khoản KWork (K-SSO)',
          description:
            'Đăng nhập an toàn vào Tài khoản KWork (K-SSO) bằng email, mật khẩu, tài khoản Google, Passkey hoặc xác thực hai lớp (2FA).',
          indexable: true,
          canonicalPath: '/login',
        }
      : {
          title: 'Sign in — KWork Account (K-SSO)',
          description:
            'Sign in securely to your KWork Account (K-SSO) with email and password, Google, Passkey/WebAuthn, or two-factor authentication.',
          indexable: true,
          canonicalPath: '/login',
        }
  }

  const publicArticleMeta: Record<string, { vi: [string, string]; en: [string, string] }> = {
    '/features': {
      vi: [
        'Tính năng K-SSO — OIDC 1.0, Passkey, 2FA, Tổ chức & SCIM',
        'Khám phá bộ tính năng xác thực và quản trị danh tính K-SSO: OpenID Connect, PKCE, Passkey/WebAuthn, tổ chức đa tenant, SCIM v2 và MCP Server.',
      ],
      en: [
        'K-SSO Features — OIDC 1.0, Passkeys, 2FA, Organizations & SCIM',
        'Explore K-SSO authentication and IAM capabilities: OpenID Connect, PKCE, Passkeys, multi-org management, SCIM v2, and MCP Server.',
      ],
    },
    '/pricing': {
      vi: [
        'Bảng giá K-SSO — Gói Free, Pro, Business & Mua thêm Quota',
        'So sánh gói dịch vụ K-SSO theo VND, hạn mức ứng dụng OIDC, MAU, thành viên tổ chức và các gói mua thêm quota linh hoạt.',
      ],
      en: [
        'K-SSO Pricing — Free, Pro, Business Plans & Quota Add-ons',
        'Compare K-SSO plans in VND, OIDC client quotas, MAU limits, organization seats, and flexible quota add-ons.',
      ],
    },
    '/guides/oidc': {
      vi: [
        'Hướng dẫn tích hợp OpenID Connect (OIDC) với K-SSO',
        'Hướng dẫn từng bước lấy issuer, discovery, cấu hình redirect URI, PKCE S256 và xác minh ID Token RS256 trên K-SSO.',
      ],
      en: [
        'OpenID Connect (OIDC) Integration Guide for K-SSO',
        'Step-by-step developer guide for OIDC discovery, callback configuration, PKCE S256, and RS256 ID Token verification.',
      ],
    },
    '/guides/quotas': {
      vi: [
        'Hướng dẫn cách tính MAU, Quota và Mua thêm dung lượng K-SSO',
        'Giải thích rõ cách tính người dùng hoạt động hàng tháng (MAU), suất ứng dụng OIDC, cảnh báo 80%/95%/100% và mua thêm quota.',
      ],
      en: [
        'MAU, Quota Metering & Add-ons Guide — K-SSO',
        'Learn how monthly active users (MAU), client quotas, 80%/95%/100% alerts, and quota add-ons work on K-SSO.',
      ],
    },
    '/policies/purchase': {
      vi: [
        'Chính sách mua hàng & gia hạn dịch vụ K-SSO',
        'Quy định về báo giá, thanh toán bằng ví hoặc VietQR SePay, kích hoạt dịch vụ, tự động gia hạn từ ví và hạ gói trên K-SSO.',
      ],
      en: [
        'Purchase & Subscription Renewal Policy — K-SSO',
        'Terms covering quotes, wallet and SePay VietQR payments, activation, optional wallet auto-renewal, and downgrades.',
      ],
    },
    '/policies/refunds': {
      vi: [
        'Chính sách hoàn tiền & tiếp nhận tra soát K-SSO',
        'Điều kiện xét hoàn tiền, công thức phân bổ ví/ngân hàng khi hoàn một phần, thời hạn xử lý và cách gửi yêu cầu tra soát.',
      ],
      en: [
        'Refund & Dispute Policy — K-SSO',
        'Refund eligibility, partial wallet/bank proportional split rules, processing SLAs, and dispute submission.',
      ],
    },
    '/policies/wallet': {
      vi: [
        'Chính sách ví trả trước & rút tiền K-SSO',
        'Điều kiện số dư đủ điều kiện rút, tài khoản ngân hàng xác minh, hạn mức rút theo ngày và quy trình xét duyệt chuyển khoản thủ công.',
      ],
      en: [
        'Prepaid Wallet & Withdrawal Policy — K-SSO',
        'Withdrawable balance eligibility, verified bank accounts, daily limits, and manual review/bank transfer payout workflow.',
      ],
    },
    '/contact': {
      vi: [
        'Liên hệ hỗ trợ Tài khoản KWork (K-SSO)',
        'Thông tin liên hệ hỗ trợ kỹ thuật, thanh toán, hoàn tiền và rút tiền của Tài khoản KWork (K-SSO) cùng khung giờ tiếp nhận.',
      ],
      en: [
        'Contact KWork Account (K-SSO) Support',
        'Official support email, phone number, business details, and operating hours for KWork Account (K-SSO).',
      ],
    },
  }

  const publicEntry = publicArticleMeta[path]
  if (publicEntry) {
    const [title, description] = publicEntry[vi ? 'vi' : 'en']
    return {
      title,
      description,
      indexable: true,
      canonicalPath: path,
    }
  }

  if (path === ROUTES.forgotPassword) {
    return {
      title: vi ? 'Đặt lại mật khẩu · Tài khoản KWork' : 'Reset password · KWork Account',
      description: vi
        ? 'Yêu cầu liên kết đặt lại mật khẩu một lần cho Tài khoản KWork của bạn.'
        : 'Request a one-time password reset link for your KWork Account.',
      indexable: false,
    }
  }

  if (path === ROUTES.signedOut) {
    return {
      title: vi ? 'Đã đăng xuất · Tài khoản KWork' : 'Signed out · KWork Account',
      description: vi
        ? 'Phiên đăng nhập Tài khoản KWork trên trình duyệt này đã kết thúc an toàn.'
        : 'Your KWork Account session on this browser has ended safely.',
      indexable: false,
    }
  }

  if (matchInteractionUid(path)) {
    return {
      title: vi ? 'Xác thực đăng nhập · Tài khoản KWork' : 'Verify sign-in · KWork Account',
      description: vi
        ? 'Xác nhận danh tính và cấp quyền ứng dụng qua KWork Single Sign-On.'
        : 'Verify your identity and approve application access with KWork Single Sign-On.',
      indexable: false,
    }
  }

  if (path === ROUTES.orgs || matchOrgRoute(path)) {
    const orgMatch = matchOrgRoute(path)
    const sectionLabels: Record<string, [string, string]> = {
      overview: ['Tổng quan tổ chức', 'Organization overview'],
      members: ['Thành viên & lời mời', 'Members & invitations'],
      apps: ['Ứng dụng OIDC tổ chức', 'Organization OIDC apps'],
      sso: ['Tên miền & Enterprise SSO', 'Domains & Enterprise SSO'],
      scim: ['Danh bạ SCIM', 'SCIM directory'],
      audit: ['Nhật ký tổ chức', 'Organization audit log'],
      billing: ['Gói & hạn mức tổ chức', 'Organization plans & quotas'],
      wallet: ['Ví & rút tiền tổ chức', 'Organization wallet'],
      settings: ['Cài đặt tổ chức', 'Organization settings'],
    }
    const pair = orgMatch ? sectionLabels[orgMatch.section] : ['Tổ chức', 'Organizations']
    return {
      title: `${pair[vi ? 0 : 1]} · KWork`,
      description: '',
      indexable: false,
    }
  }

  if (path === ROUTES.internalBilling) {
    return {
      title: vi ? 'Tài chính & đối soát · K-SSO' : 'Finance & reconciliation · K-SSO',
      description: '',
      indexable: false,
    }
  }

  if (path === ROUTES.internalSettings) {
    return {
      title: vi ? 'Cấu hình chung · K-SSO' : 'General settings · K-SSO',
      description: '',
      indexable: false,
    }
  }

  if (path === ROUTES.billing || path === ROUTES.wallet) {
    const title =
      path === ROUTES.wallet ? (vi ? 'Ví' : 'Wallet') : vi ? 'Gói & thanh toán' : 'Plans & billing'
    return { title: title + ' · KWork', description: '', indexable: false }
  }
  if (path === ROUTES.notifications) {
    return {
      title: vi ? 'Thông báo · Tài khoản KWork' : 'Notifications · KWork Account',
      description: '',
      indexable: false,
    }
  }

  if (path === ROUTES.account) {
    return {
      title: vi ? 'Tổng quan tài khoản · Tài khoản KWork' : 'Account overview · KWork Account',
      description: vi
        ? 'Quản lý hồ sơ, địa chỉ email và ứng dụng liên kết trên Tài khoản KWork.'
        : 'Manage your profile, email address, and linked applications.',
      indexable: false,
    }
  }

  if (path === ROUTES.accountSecurity) {
    return {
      title: vi ? 'Mật khẩu, Passkey & 2FA · Tài khoản KWork' : 'Password, Passkeys & 2FA · KWork Account',
      description: vi
        ? 'Cài đặt mật khẩu, Passkey/WebAuthn, ứng dụng xác thực 2FA và mã dự phòng.'
        : 'Manage password, Passkeys/WebAuthn, 2FA authenticator, and recovery codes.',
      indexable: false,
    }
  }

  if (path === ROUTES.accountSessions) {
    return {
      title: vi ? 'Thiết bị đang đăng nhập · Tài khoản KWork' : 'Active sessions · KWork Account',
      description: vi
        ? 'Kiểm tra và đăng xuất từ xa các thiết bị đang mở Tài khoản KWork.'
        : 'Review and revoke active browser sessions across your devices.',
      indexable: false,
    }
  }

  if (path === ROUTES.accountApplications || matchAccountApplicationId(path)) {
    return {
      title: vi ? 'Ứng dụng OIDC của tôi · Tài khoản KWork' : 'My OIDC applications · KWork Account',
      description: vi
        ? 'Đăng ký và cấu hình ứng dụng OIDC tích hợp đăng nhập một lần K-SSO.'
        : 'Register and configure personal OIDC client applications.',
      indexable: false,
    }
  }

  if (path === ROUTES.accountMcp || path === ROUTES.accountMcpAuthorize || path === ROUTES.internalMcp) {
    return {
      title: vi ? 'MCP Server & AI Agents · Tài khoản KWork' : 'MCP Server & AI Agents · KWork Account',
      description: vi
        ? 'Kết nối Codex, Claude Code, Cursor và VS Code với K-SSO MCP Server qua OAuth 2.1.'
        : 'Connect Codex, Claude Code, Cursor, and VS Code to K-SSO MCP Server over OAuth 2.1.',
      indexable: false,
    }
  }

  if (path === ROUTES.internalTelegram) {
    return {
      title: vi ? 'Telegram Super Admin Bot · K-SSO' : 'Telegram Super Admin Bot · K-SSO',
      description: vi
        ? 'Cấu hình và giám sát Telegram Super Admin Bot cho hệ thống K-SSO.'
        : 'Configure and monitor the K-SSO Telegram Super Admin Bot.',
      indexable: false,
    }
  }

  if (path === ROUTES.internalAi) {
    return {
      title: vi ? 'Quản lý AI & Token · K-SSO' : 'AI & Token Management · K-SSO',
      description: vi
        ? 'Quản trị Trợ lý AI K-SSO, cấu hình OpenAI HTTP /v1, API Key, Model và hạn mức token.'
        : 'Manage K-SSO AI Assistant, OpenAI HTTP /v1 endpoint, API key, model, and token quotas.',
      indexable: false,
    }
  }

  if (path.startsWith(ROUTES.internal) || matchInternalClientId(path) || matchInternalUserId(path)) {
    return {
      title: vi ? 'Trung tâm quản trị IAM · K-SSO' : 'IAM Admin Console · K-SSO',
      description: vi
        ? 'Quản trị thành viên, ứng dụng OIDC, chính sách bảo mật và nhật ký kiểm toán K-SSO.'
        : 'Manage directory users, OIDC clients, security policies, and audit logs.',
      indexable: false,
    }
  }

  return {
    title: vi ? 'Tài khoản KWork (K-SSO)' : 'KWork Account (K-SSO)',
    description: vi
      ? 'Hệ thống Tài khoản tập trung và Đăng nhập Một lần (SSO) của KWork.'
      : 'KWork Central Account and Single Sign-On platform.',
    indexable: false,
  }
}

export function RouteSeo() {
  const { location } = useRouter()
  const { locale, t } = useI18n()

  const route = location.pathname.replace(/\/+$/, '') || '/'
  const publicPath = isPublicArticle(route) || route === '/' || route === '/login'
  const manifest = useApiResource<{
    origin: string
    pages: {
      path: string
      canonicalUrl: string
      title: { vi: string; en: string }
      description: { vi: string; en: string }
      indexable: boolean
      structuredData: { '@context': string; '@graph': Record<string, unknown>[] }
    }[]
  }>(publicPath ? '/public/seo/manifest' : null)
  useEffect(() => {
    const vi = locale === 'vi'
    const normalizedPath = route
    const article = manifest.data?.pages.find((p) => p.path === normalizedPath)
    const canonicalHref = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href
    const schemaId = 'page-structured-data'
    let schema = document.getElementById(schemaId)
    if (article) {
      if (!schema) {
        schema = document.createElement('script')
        schema.id = schemaId
        schema.setAttribute('type', 'application/ld+json')
        document.head.appendChild(schema)
      }
      const graph = article.structuredData['@graph'].map((node, i) => {
        if (i === 0)
          return {
            ...node,
            name: article.title[locale],
            description: article.description[locale],
            inLanguage: locale,
          }
        if (node['@type'] === 'FAQPage') {
          const mainEntity = ([1, 2, 3, 4, 5, 6] as const).map((n) => ({
            '@type': 'Question',
            name: t(`faq${n}Q`),
            acceptedAnswer: { '@type': 'Answer', text: t(`faq${n}A`) },
          }))
          return { ...node, inLanguage: locale, mainEntity }
        }
        return node
      })
      schema.textContent = JSON.stringify({ ...article.structuredData, '@graph': graph })
    } else if (publicPath && canonicalHref && new URL(canonicalHref).pathname === route) {
      // The first response already contains the canonical language and structured data.
      return
    } else {
      schema?.remove()
    }
    const meta = article
      ? {
          title: article.title[locale],
          description: article.description[locale],
          canonicalPath: article.path,
          indexable: article.indexable,
        }
      : resolveRouteSeo(normalizedPath, vi)
    const canonicalUrl =
      article?.canonicalUrl ?? new URL(meta.canonicalPath ?? normalizedPath, window.location.origin).href

    document.documentElement.lang = locale
    document.title = meta.title
    setMetaByName('description', meta.description)
    setMetaByName(
      'robots',
      meta.indexable
        ? 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1'
        : 'noindex, nofollow',
    )
    setMetaByName('googlebot', meta.indexable ? 'index, follow' : 'noindex, nofollow')
    if (meta.indexable) {
      setCanonical(canonicalUrl)
      setMetaByProperty('og:url', canonicalUrl)
      const image = new URL('/og-image.png', canonicalUrl).href
      for (const property of ['og:image', 'og:image:url', 'og:image:secure_url'])
        setMetaByProperty(property, image)
      setMetaByName('twitter:image', image)
    } else {
      document.querySelector('link[rel="canonical"]')?.remove()
      document.querySelector('meta[property="og:url"]')?.remove()
    }
    setMetaByProperty('og:title', meta.title)
    setMetaByProperty('og:description', meta.description)
    setMetaByProperty('og:locale', vi ? 'vi_VN' : 'en_US')
    setMetaByName('twitter:title', meta.title)
    setMetaByName('twitter:description', meta.description)
  }, [locale, route, publicPath, manifest.data, t])

  return null
}
