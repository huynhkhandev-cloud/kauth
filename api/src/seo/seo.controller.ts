import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CommerceService } from '../billing/commerce.service.js';
import { publicOrganization, structuredData } from './structured-data.js';
import { publicArticle } from './page-content.js';
import { Public } from '../authorization/access.guard.js';
import { Settings } from '../config/settings.js';
import { GeneralSettingsService } from '../settings/general-settings.service.js';
import { buildRobotsTxt, buildSitemapXml, PUBLIC_PAGE_REGISTRY } from './public-pages.js';

@ApiTags('Public SEO')
@Public()
@Controller()
export class PublicSeoController {
  constructor(
    private readonly settings: Settings,
    private readonly generalSettings: GeneralSettingsService,
    private readonly commerce: CommerceService,
  ) {}

  @Get('api/v1/public/seo/page')
  article(@Query('path') path: string) {
    return publicArticle(path, this.generalSettings, this.commerce);
  }

  @Get('api/v1/public/seo/manifest')
  @ApiOkResponse({ description: 'Canonical public pages registry and organization structured data.' })
  async manifest(@Res() res: Response) {
    const { dto: general, cacheable } = await this.generalSettings.getPublishedForHttp();
    const origin = this.settings.origin.replace(/\/+$/, '');
    const organization = publicOrganization(general, origin);
    res.setHeader('Cache-Control', cacheable ? 'public, max-age=300, must-revalidate' : 'no-store');
    res.status(200).json({
      origin,
      canonicalCount: PUBLIC_PAGE_REGISTRY.filter((p) => p.published && p.indexable).length,
      pages: PUBLIC_PAGE_REGISTRY.filter((p) => p.published).map((p) => ({
        ...p,
        structuredData: structuredData(p, origin, organization),
        canonicalUrl: `${origin}${p.canonicalPath === '/' ? '/' : p.canonicalPath}`,
      })),
      organization,
      settingsVersion: general.version,
    });
  }

  @Get('sitemap.xml')
  sitemap(@Res() res: Response) {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    res.status(200).send(buildSitemapXml(this.settings.origin));
  }

  @Get('robots.txt')
  robots(@Res() res: Response) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    res.status(200).send(buildRobotsTxt(this.settings.origin));
  }
}
