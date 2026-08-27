import { Module, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { join } from 'path';
import * as fs from 'node:fs';
import fastifyStatic from '@fastify/static';
import { EnvironmentService } from '../environment/environment.service';
import { WorkspaceModule } from '../../core/workspace/workspace.module';
import { WorkspaceService } from '../../core/workspace/services/workspace.service';
import { WorkspaceRepo } from '@docmost/db/repos/workspace/workspace.repo';

const BOOT_DATA_TTL_MS = 30 * 1000;

@Module({
  imports: [WorkspaceModule],
})
export class StaticModule implements OnModuleInit {
  private bootDataCache = new Map<string, { script: string; at: number }>();

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly environmentService: EnvironmentService,
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceRepo: WorkspaceRepo,
  ) {}

  /**
   * Resolves the workspace for this request the same way DomainMiddleware
   * does; the SPA fallback route is registered on the raw HTTP adapter, so
   * Nest middleware does not run for it.
   */
  private async resolveWorkspaceId(req: any): Promise<string | null> {
    if (this.environmentService.isSelfHosted()) {
      const workspace = await this.workspaceRepo.findFirst();
      return workspace?.id ?? null;
    }
    const host: string = req.headers?.host ?? '';
    const subdomain = host.split('.')[0];
    if (!subdomain) return null;
    const workspace = await this.workspaceRepo.findByHostname(subdomain);
    return workspace?.id ?? null;
  }

  /**
   * The public workspace data the client fetches before it can render the
   * auth screens, inlined into the document so first render does not wait
   * on an extra request round trip.
   */
  private async getBootDataScript(workspaceId: string): Promise<string> {
    const cached = this.bootDataCache.get(workspaceId);
    if (cached && Date.now() - cached.at < BOOT_DATA_TTL_MS) {
      return cached.script;
    }
    const data = await this.workspaceService.getWorkspacePublicData(workspaceId);
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    const script = `<script>window.BOOT_WORKSPACE=${json};</script>`;
    this.bootDataCache.set(workspaceId, { script, at: Date.now() });
    return script;
  }

  public async onModuleInit() {
    const httpAdapter = this.httpAdapterHost.httpAdapter;
    const app = httpAdapter.getInstance();

    const clientDistPath = join(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      'client/dist',
    );

    const indexFilePath = join(clientDistPath, 'index.html');

    if (fs.existsSync(clientDistPath) && fs.existsSync(indexFilePath)) {
      const indexTemplateFilePath = join(clientDistPath, 'index-template.html');
      const windowVar = '<!--window-config-->';

      const configString = {
        ENV: this.environmentService.getNodeEnv(),
        APP_URL: this.environmentService.getAppUrl(),
        CLOUD: this.environmentService.isCloud(),
        FILE_UPLOAD_SIZE_LIMIT:
          this.environmentService.getFileUploadSizeLimit(),
        FILE_IMPORT_SIZE_LIMIT:
          this.environmentService.getFileImportSizeLimit(),
        DRAWIO_URL: this.environmentService.getDrawioUrl(),
        SUBDOMAIN_HOST: this.environmentService.isCloud()
          ? this.environmentService.getSubdomainHost()
          : undefined,
        COLLAB_URL: this.environmentService.getCollabUrl(),
        BILLING_TRIAL_DAYS: this.environmentService.isCloud()
          ? this.environmentService.getBillingTrialDays()
          : undefined,
        POSTHOG_HOST: this.environmentService.getPostHogHost(),
        POSTHOG_KEY: this.environmentService.getPostHogKey(),
        AI_VECTOR_DRIVER:
          this.environmentService.getAiVectorDriver() === 'turbopuffer'
            ? 'turbopuffer'
            : undefined,
      };

      const windowScriptContent = `<script>window.CONFIG=${JSON.stringify(configString)};</script>`;

      if (!fs.existsSync(indexTemplateFilePath)) {
        fs.copyFileSync(indexFilePath, indexTemplateFilePath);
      }

      const html = fs.readFileSync(indexTemplateFilePath, 'utf8');
      const transformedHtml = html.replace(windowVar, windowScriptContent);

      fs.writeFileSync(indexFilePath, transformedHtml);

      const RENDER_PATH = '*';

      await app.register(fastifyStatic, {
        root: clientDistPath,
        wildcard: false,
        preCompressed: true,
        setHeaders: (reply: any, pathName: string) => {
          // Vite content-hashes everything under /assets, so they can be cached forever
          if (/[\\/]assets[\\/]/.test(pathName)) {
            reply.header(
              'Cache-Control',
              'public, max-age=31536000, immutable',
            );
          }
        },
      });

      app.get(RENDER_PATH, async (req: any, res: any) => {
        let html = transformedHtml;
        try {
          const workspaceId =
            req.raw?.workspaceId ??
            req.workspaceId ??
            (await this.resolveWorkspaceId(req));
          if (workspaceId) {
            const bootScript = await this.getBootDataScript(workspaceId);
            html = html.replace('</body>', `${bootScript}</body>`);
          }
        } catch {
          // Serve the document without boot data; the client falls back to
          // fetching it.
        }
        res
          // Short freshness window: repeat visits within a minute reuse the
          // cached document, while deploys still propagate quickly.
          .header('Cache-Control', 'public, max-age=60, must-revalidate')
          .type('text/html')
          .send(html);
      });
    }
  }
}
