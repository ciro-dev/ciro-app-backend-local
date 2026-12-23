import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { CIRO_ID_PATTERN } from '../users/ciro-id.util';
import {
  PROFILE_CODE_PATTERN,
  androidAssetLinks,
  appleAppSiteAssociation,
} from './app-links.util';

/**
 * `ciroId` and `code` must already match `CIRO_ID_PATTERN` and
 * `PROFILE_CODE_PATTERN`: they are not escaped here.
 */
function renderProfilePage(ciroId: string, code: string): string {
  const stores = [
    [process.env.REELS_IOS_STORE_URL, 'Download on the App Store'],
    [process.env.REELS_ANDROID_STORE_URL, 'Get it on Google Play'],
  ]
    .filter(([url]) => url)
    .map(([url, label]) => `<p><a href="${url}">${label}</a></p>`)
    .join('\n  ');

  // No script (Helmet's CSP blocks inline ones) and no automatic jump to
  // `cirochat:`, which shows an error on iOS when the app is not installed.
  // The empty host (`///`) makes the path match the app's `/u/...` route.
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${ciroId} on CiroChat</title>
  <style>
    body { font-family: system-ui, sans-serif; text-align: center; padding: 48px 24px; }
    .open { display: inline-block; padding: 14px 28px; border-radius: 14px; background: #4ca440; color: #fff; text-decoration: none; }
  </style>
</head>
<body>
  <p>Find <strong>${ciroId}</strong> on CiroChat.</p>
  <p><a class="open" href="cirochat:///u/${ciroId}/${code}">Open in CiroChat</a></p>
  ${stores}
</body>
</html>`;
}

/**
 * Profile links (`https://cirochat.com/u/:ciroId/:code`, held by a user's QR
 * code) and the files that let iOS and Android open them directly in the app.
 *
 * Public, and outside the JSON response envelope (`@Res()`): browsers need
 * HTML, and Apple and Google reject wrapped files.
 */
@Controller()
export class AppLinksController {
  /**
   * GET /u/:ciroId/:code
   *
   * Seen only when the phone did not open the app itself. The user is not
   * looked up, so the page does not reveal whether the link is still valid;
   * the app does that with GET /users/ciro-id/:ciroId/:code. 404 if the link
   * is malformed.
   */
  @Get('u/:ciroId/:code')
  openProfile(
    @Param('ciroId') requestedCiroId: string,
    @Param('code') code: string,
    @Res() res: Response,
  ) {
    const ciroId = requestedCiroId.toLowerCase();
    if (!CIRO_ID_PATTERN.test(ciroId) || !PROFILE_CODE_PATTERN.test(code)) {
      throw new NotFoundException('Invalid profile link');
    }
    res.type('html').send(renderProfilePage(ciroId, code));
  }

  @Get('.well-known/apple-app-site-association')
  appleAppSiteAssociation(@Res() res: Response) {
    res.json(appleAppSiteAssociation());
  }

  @Get('.well-known/assetlinks.json')
  androidAssetLinks(@Res() res: Response) {
    res.json(androidAssetLinks());
  }
}
