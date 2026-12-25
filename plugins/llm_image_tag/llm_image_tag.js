(function () {
  'use strict';

  const PLUGIN_IDS = ['llm_image_tag', 'LLMImageTag'];
  const MENU_ITEM_ID = 'llm-image-tag-menu-item';
  const OPERATIONS_TOGGLE_ID = 'operation-menu';
  const BATCH_MENU_ITEM_ID = 'llm-image-tag-batch-menu-item';

  function getImageIdFromURL() {
    try {
      const pathMatch = window.location.pathname.match(/\/images\/(\d+)/);
      if (pathMatch) return parseInt(pathMatch[1], 10);
      const hashMatch = window.location.hash.match(/\/images\/(\d+)/);
      if (hashMatch) return parseInt(hashMatch[1], 10);
    } catch (e) {
      console.error('[LLMImageTag] Failed to parse image id from URL:', e);
    }
    return undefined;
  }

  function getBaseURL() {
    const base = document.querySelector('base')?.getAttribute('href') || '/';
    return new URL(base, window.location.href);
  }

  function getGraphqlURL() {
    return new URL('graphql', getBaseURL()).toString();
  }

  function getPluginAssetURL(pluginId, assetPath) {
    return new URL(
      `plugin/${pluginId}/assets/${assetPath}`,
      getBaseURL()
    ).toString();
  }

  function getStreamAssetURL(pluginId, imageId, requestId) {
    return new URL(
      `plugin/${pluginId}/assets/results/${imageId}_${requestId}_stream.json`,
      getBaseURL()
    ).toString();
  }

  async function graphqlRequest(graphqlURL, query, variables) {
    const res = await fetch(graphqlURL, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const json = await res.json();
    if (json.errors?.length) {
      const msg = json.errors.map((e) => e.message).join('; ');
      throw new Error(msg || 'GraphQL error');
    }
    return json.data;
  }

  async function resolvePluginId(graphqlURL) {
    const query = `query { plugins { id name } }`;
    try {
      const data = await graphqlRequest(graphqlURL, query);
      if (!data || !data.plugins) return null;

      const plugins = data.plugins;
      for (const p of plugins) {
        if (PLUGIN_IDS.includes(p.id)) return p.id;
      }
      for (const p of plugins) {
        if (PLUGIN_IDS.includes(p.name)) return p.id;
      }
      for (const p of plugins) {
        const n = (p.name || '').toLowerCase();
        const i = (p.id || '').toLowerCase();
        if (n.includes('llm') && n.includes('tag')) return p.id;
        if (i.includes('llm') && i.includes('tag')) return p.id;
      }
      return null;
    } catch (e) {
      console.error('[LLMImageTag] Failed to resolve plugin id:', e);
      return null;
    }
  }

  async function fetchPluginSettingValue(graphqlURL, pluginIds, key) {
    const query = `
      query Configuration($ids: [ID!]) {
        configuration { plugins(include: $ids) }
      }
    `;
    try {
      const data = await graphqlRequest(graphqlURL, query, { ids: pluginIds });
      const settingsMap = data?.configuration?.plugins || {};
      for (const id of pluginIds) {
        const settings = settingsMap[id];
        if (settings && typeof settings === 'object' && settings[key] !== undefined) {
          return settings[key];
        }
      }
    } catch (e) {
      console.error('[LLMImageTag] Failed to read plugin setting:', key, e);
    }
    return undefined;
  }

  function isTruthySetting(v) {
    if (typeof v === 'boolean') return v;
    if (v === undefined || v === null) return false;
    return ['true', '1', 'yes', 'on'].includes(String(v).trim().toLowerCase());
  }


  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForJobComplete(graphqlURL, jobId, isCancelled) {
    const query = `
      query FindJob($input: FindJobInput!) {
        findJob(input: $input) { status error }
      }
    `;
    const intervalMs = 1000;
    while (!isCancelled()) {
      const data = await graphqlRequest(graphqlURL, query, {
        input: { id: jobId },
      });
      const job = data?.findJob;
      if (job?.status === 'FINISHED') return job;
      if (job?.status === 'FAILED') {
        throw new Error(job?.error || 'LLM task failed.');
      }
      if (job?.status === 'CANCELLED') {
        throw new Error('LLM task cancelled.');
      }
      await sleep(intervalMs);
    }
    throw new Error('LLM task cancelled.');
  }

  async function waitForTagResults(pluginId, imageId, requestId, isCancelled) {
    const url = getPluginAssetURL(
      pluginId,
      `results/${imageId}_${requestId}.json`
    );
    const intervalMs = 500;
    while (!isCancelled()) {
      const res = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
      });
      if (res.ok) {
        try {
          return await res.json();
        } catch (e) {
          throw new Error('Failed to parse LLM tag results.');
        }
      }
      if (res.status && res.status !== 404) {
        throw new Error(
          `Failed to fetch LLM tag results (HTTP ${res.status})`
        );
      }
      await sleep(intervalMs);
    }
    throw new Error('LLM task cancelled.');
  }

  async function pollStreamResults(pluginId, imageId, requestId, isCancelled, onProgress, isFinished) {
    const url = getStreamAssetURL(pluginId, imageId, requestId);
    let lastReasoning = '';
    let lastOutput = '';
    // The stream file only exists while the task is running; polling much
    // faster than this mostly produces 404 noise before the first chunk.
    const intervalMs = 250;

    while (!isCancelled() && !(isFinished && isFinished())) {
      try {
        const res = await fetch(url, {
          credentials: 'include',
          cache: 'no-store',
        });
        if (res.ok) {
          const data = await res.json();
          if (data.reasoning !== lastReasoning || data.output !== lastOutput) {
            lastReasoning = data.reasoning || '';
            lastOutput = data.output || '';
            onProgress(lastReasoning, lastOutput);
          }
          if (data.done) break;
        }
      } catch (e) {
        // file not yet available
      }
      await sleep(intervalMs);
    }
  }

  async function findImageTagIds(graphqlURL, imageId) {
    const query = `
      query FindImage($id: ID!) {
        findImage(id: $id) {
          tags { id name }
        }
      }
    `;
    const data = await graphqlRequest(graphqlURL, query, { id: imageId });
    const tags = data?.findImage?.tags ?? [];
    return tags.map((t) => t.id);
  }

  function basenameFromPath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return null;
    let path = rawPath;
    if (rawPath.includes('://')) {
      try {
        path = new URL(rawPath).pathname || rawPath;
      } catch (e) {
        path = rawPath;
      }
    }
    const trimmed = path.split('?')[0].split('#')[0];
    const parts = trimmed.split(/[\\/]/);
    return parts[parts.length - 1] || null;
  }

  async function findImageFilename(graphqlURL, imageId) {
    const query = `
      query FindImage($id: ID!) {
        findImage(id: $id) {
          paths { image }
          files { path basename }
          visual_files {
            ... on ImageFile { path basename }
            ... on VideoFile { path basename }
          }
        }
      }
    `;
    try {
      const data = await graphqlRequest(graphqlURL, query, { id: imageId });
      const image = data?.findImage || null;
      let path = null;
      let basename = null;
      if (Array.isArray(image?.files) && image.files.length) {
        basename = image.files[0]?.basename || null;
        path = image.files[0]?.path || null;
      }
      if (!basename && Array.isArray(image?.visual_files) && image.visual_files.length) {
        basename = image.visual_files[0]?.basename || null;
      }
      if (!path && Array.isArray(image?.visual_files) && image.visual_files.length) {
        path = image.visual_files[0]?.path || null;
      }
      if (!path) {
        path = image?.paths?.image || null;
      }
      return basename || basenameFromPath(path);
    } catch (e) {
      console.error('[LLMImageTag] Failed to resolve image filename:', e);
      return null;
    }
  }

  async function findTagMatch(graphqlURL, name) {
    const query = `
      query FindTags($filter: FindFilterType) {
        findTags(filter: $filter) {
          tags { id name aliases }
        }
      }
    `;
    const data = await graphqlRequest(graphqlURL, query, {
      filter: { q: name, per_page: 25 },
    });
    const tags = data?.findTags?.tags ?? [];
    const needle = name.trim().toLowerCase();
    const exact = tags.find((t) => (t.name || '').toLowerCase() === needle) || null;
    const alias = tags.find((t) =>
      (t.aliases || []).some((a) => (a || '').toLowerCase() === needle)
    ) || null;
    return { exact, alias };
  }

  async function createTagSafe(graphqlURL, name, aliasOwner) {
    try {
      const created = await createTag(graphqlURL, name);
      return { id: created?.id || null, created: true };
    } catch (e) {
      console.error('[LLMImageTag] Tag create failed:', {
        name,
        error: e?.message || String(e),
      });
      if (aliasOwner?.id) {
        console.error('[LLMImageTag] Falling back to alias owner tag:', {
          name,
          aliasOwner: aliasOwner.name,
          aliasOwnerId: aliasOwner.id,
        });
        return { id: aliasOwner.id, created: false };
      }
      return { id: null, created: false, error: e };
    }
  }

  async function createTag(graphqlURL, name) {
    const mutation = `
      mutation TagCreate($input: TagCreateInput!) {
        tagCreate(input: $input) { id name }
      }
    `;
    const data = await graphqlRequest(graphqlURL, mutation, {
      input: { name },
    });
    return data?.tagCreate;
  }

  async function updateImageTags(graphqlURL, imageId, tagIds) {
    const mutation = `
      mutation ImageUpdate($input: ImageUpdateInput!) {
        imageUpdate(input: $input) { id }
      }
    `;
    console.error('[LLMImageTag] Updating image tags:', {
      imageId,
      tagCount: tagIds.length,
      tagIds,
    });
    await graphqlRequest(graphqlURL, mutation, {
      input: { id: imageId, tag_ids: tagIds },
    });
  }

  async function runTag(imageId) {
    const mutation = `
      mutation RunPluginTask($plugin_id: ID!, $args_map: Map!, $description: String) {
        runPluginTask(plugin_id: $plugin_id, args_map: $args_map, description: $description)
      }
    `;
    const requestId = `req_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 10)}`;
    const args_map = {
      mode: 'tag_image_task',
      image_id: imageId,
      request_id: requestId,
    };
    const graphqlURL = getGraphqlURL();
    const filename = await findImageFilename(graphqlURL, imageId);
    const suffix = filename || `image ${imageId}`;
    const description = `llm_image_tag: ${suffix}`;
    console.error('[LLMImageTag] Task description:', description);

    const resolvedId = await resolvePluginId(graphqlURL);
    if (!resolvedId) {
      console.error('[LLMImageTag] Could not resolve plugin id. Aborting to avoid server error.');
      alert('LLM Image Tag plugin not found on server. Try reloading plugins and refreshing the page.');
      return null;
    }

    try {
      const res = await fetch(graphqlURL, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: mutation,
          variables: { plugin_id: resolvedId, args_map, description },
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const json = await res.json();
      if (json.errors) {
        console.error('[LLMImageTag] GraphQL errors:', json.errors);
        alert('Failed to start image tagging. See console for details.');
        return null;
      }
      const jobId = json.data?.runPluginTask || null;
      console.error('[LLMImageTag] Tagging queued as job:', jobId);
      return { jobId, pluginId: resolvedId, requestId };
    } catch (e) {
      console.error('[LLMImageTag] Request failed:', e);
      alert('Failed to start image tagging. See console for details.');
      return null;
    }
  }

  function getRelativePathname() {
    try {
      let pathname = window.location.pathname || '/';
      const basePath = getBaseURL().pathname || '/';
      const normalizedBase = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
      if (
        normalizedBase &&
        (pathname === normalizedBase || pathname.startsWith(normalizedBase + '/'))
      ) {
        pathname = pathname.slice(normalizedBase.length) || '/';
      }
      if (!pathname.startsWith('/')) pathname = '/' + pathname;
      pathname = pathname.replace(/\/+$/, '');
      return pathname || '/';
    } catch (e) {
      return window.location.pathname || '';
    }
  }

  function isImageListPage() {
    return getRelativePathname() === '/images';
  }

  function parseImageIdFromHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, window.location.href);
      const match = url.pathname.match(/\/images\/(\d+)(?:\/|$)/);
      if (match) return parseInt(match[1], 10);
    } catch (e) {
      const match = String(href).match(/\/images\/(\d+)(?:[/?#]|$)/);
      if (match) return parseInt(match[1], 10);
    }
    return null;
  }
  function parseImageIdFromSrc(src) {
    if (!src) return null;
    try {
      const url = new URL(src, window.location.href);
      const match = url.pathname.match(/\/image\/(\d+)(?:\/|$)/);
      if (match) return parseInt(match[1], 10);
    } catch (e) {
      const match = String(src).match(/\/image\/(\d+)(?:[/?#]|$)/);
      if (match) return parseInt(match[1], 10);
    }
    return null;
  }

  function findImageIdInElement(el) {
    if (!el) return null;
    if (el.matches && el.matches('a[href]')) {
      const id = parseImageIdFromHref(el.getAttribute('href'));
      if (id) return id;
    }
    if (el.querySelectorAll) {
      const anchors = el.querySelectorAll('a[href]');
      for (const a of anchors) {
        const id = parseImageIdFromHref(a.getAttribute('href'));
        if (id) return id;
      }
      const imgs = el.querySelectorAll('img[src]');
      for (const img of imgs) {
        const id = parseImageIdFromSrc(img.getAttribute('src'));
        if (id) return id;
      }
    }
    return null;
  }

  function collectSelectedImageIds() {
    const ids = [];
    const seen = new Set();
    const add = (id) => {
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    };
    const checked = document.querySelectorAll(
      '.grid-card input.card-check:checked, .wall-item input.wall-item-check:checked, td.select-col input[type="checkbox"]:checked'
    );
    checked.forEach((cb) => {
      const holder = cb.closest('.grid-card, .wall-item, tr') || cb.parentElement;
      add(findImageIdInElement(holder));
    });
    return ids;
  }

  function collectRenderedImageIds() {
    const root =
      document.querySelector('.item-list-container.image-list') ||
      document.querySelector('.sidebar-pane-content') ||
      document.body;
    const ids = [];
    const seen = new Set();
    const add = (id) => {
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    };
    if (root) {
      root.querySelectorAll('a[href]').forEach((a) => {
        add(parseImageIdFromHref(a.getAttribute('href')));
      });
      root.querySelectorAll('img[src]').forEach((img) => {
        add(parseImageIdFromSrc(img.getAttribute('src')));
      });
    }
    return ids;
  }

  function collectImageTargetIds() {
    const selected = collectSelectedImageIds();
    if (selected.length) return selected;
    return collectRenderedImageIds();
  }

  async function startBatchTask(ids, options) {
    const mutation = `
      mutation RunPluginTask($plugin_id: ID!, $args_map: Map!, $description: String) {
        runPluginTask(plugin_id: $plugin_id, args_map: $args_map, description: $description)
      }
    `;
    if (!ids || !ids.length) {
      throw new Error('No images to tag.');
    }
    const requestId = `req_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 10)}`;
    const args_map = {
      mode: 'tag_image_batch',
      image_ids: ids,
      allow_create_new: !!options?.allowCreateNew,
      skip_tagged: !!options?.skipTagged,
      request_id: requestId,
    };
    const graphqlURL = getGraphqlURL();
    const resolvedId = await resolvePluginId(graphqlURL);
    if (!resolvedId) {
      throw new Error(
        'LLM Image Tag plugin not found on server. Try reloading plugins and refreshing the page.'
      );
    }
    const description = `llm_image_tag: batch (${ids.length} images)`;
    const data = await graphqlRequest(graphqlURL, mutation, {
      plugin_id: resolvedId,
      args_map,
      description,
    });
    const jobId = data?.runPluginTask || null;
    console.error('[LLMImageTag] Batch tagging queued as job:', jobId);
    return { jobId, pluginId: resolvedId, requestId };
  }

  function openBatchModal(targetIds) {
    const PluginApi = window.PluginApi;
    if (!PluginApi?.React || !PluginApi?.ReactDOM) {
      alert('LLM Image Tag: PluginApi is not available in this UI context.');
      return false;
    }
    if (!PluginApi?.libraries?.Bootstrap) {
      alert('LLM Image Tag: Bootstrap components are not available.');
      return false;
    }
    const React = PluginApi.React;
    const ReactDOM = PluginApi.ReactDOM;
    const { Modal, Button, Form, Spinner } = PluginApi.libraries.Bootstrap;
    if (!Modal || !Button || !Form || !Spinner) {
      alert('LLM Image Tag: Required UI components are missing.');
      return false;
    }

    const container = document.createElement('div');
    container.className = 'llm-image-tag-batch-modal-container';
    document.body.appendChild(container);

    const styleId = 'llm-image-tag-batch-modal-styles';
    if (!document.getElementById(styleId)) {
      const styleEl = document.createElement('style');
      styleEl.id = styleId;
      styleEl.textContent =
        '.llm-image-tag-batch-modal-wrapper { pointer-events: none !important; }' +
        '.llm-image-tag-batch-modal-dialog { pointer-events: auto; max-width: 640px; }';
      document.head.appendChild(styleEl);
    }

    function BatchModal() {
      const { useEffect, useMemo, useRef, useState } = React;
      const graphqlURL = useMemo(() => getGraphqlURL(), []);
      const [phase, setPhase] = useState('confirm');
      const [allowCreateNew, setAllowCreateNew] = useState(false);
      const [skipTagged, setSkipTagged] = useState(false);
      const [starting, setStarting] = useState(false);
      const [jobInfo, setJobInfo] = useState(null);
      const [status, setStatus] = useState(null);
      const [jobState, setJobState] = useState(null);
      const [cancelled, setCancelled] = useState(false);
      const [error, setError] = useState('');
      const cancelledRef = useRef(false);

      useEffect(() => {
        let stopped = false;
        (async () => {
          try {
            const [allowVal, skipVal] = await Promise.all([
              fetchPluginSettingValue(graphqlURL, PLUGIN_IDS, 'batchAllowCreateNewTags'),
              fetchPluginSettingValue(graphqlURL, PLUGIN_IDS, 'batchSkipAlreadyTagged'),
            ]);
            if (!stopped) {
              setAllowCreateNew(isTruthySetting(allowVal));
              setSkipTagged(isTruthySetting(skipVal));
            }
          } catch (e) {
            console.error('[LLMImageTag] Failed to load batch settings:', e);
          }
        })();
        return () => {
          stopped = true;
        };
      }, [graphqlURL]);

      useEffect(() => {
        if (phase !== 'running' || !jobInfo?.requestId) return;
        let stopped = false;
        let timer = null;
        const poll = async () => {
          if (stopped || cancelledRef.current) return;
          try {
            const assetUrl = getPluginAssetURL(
              jobInfo.pluginId,
              `results/batch_${jobInfo.requestId}.json`
            );
            const res = await fetch(assetUrl, {
              credentials: 'include',
              cache: 'no-store',
            });
            let data = null;
            if (res.ok) {
              try {
                data = await res.json();
              } catch (e) {
                data = null;
              }
              if (data && !stopped) setStatus(data);
            }
            if (data?.finished) {
              if (!stopped) setPhase('done');
              return;
            }
            if (jobInfo.jobId) {
              try {
                const jobData = await graphqlRequest(
                  graphqlURL,
                  `query FindJob($input: FindJobInput!) { findJob(input: $input) { status error progress } }`,
                  { input: { id: jobInfo.jobId } }
                );
                const job = jobData?.findJob || null;
                if (job && !stopped) setJobState(job);
                if (job?.status === 'CANCELLED') {
                  if (!stopped) {
                    setCancelled(true);
                    setPhase('done');
                  }
                  return;
                }
                if (job?.status === 'FAILED') {
                  if (!stopped) {
                    setError(job?.error || 'LLM batch task failed.');
                    setPhase('done');
                  }
                  return;
                }
                if (job?.status === 'FINISHED') {
                  try {
                    const finalRes = await fetch(assetUrl, {
                      credentials: 'include',
                      cache: 'no-store',
                    });
                    if (finalRes.ok) {
                      const finalData = await finalRes.json();
                      if (!stopped) setStatus(finalData);
                    }
                  } catch (e) {
                    // ignore final status fetch errors
                  }
                  if (!stopped) setPhase('done');
                  return;
                }
              } catch (jobErr) {
                console.error('[LLMImageTag] Failed to poll batch job:', jobErr);
              }
            }
          } catch (e) {
            console.error('[LLMImageTag] Failed to poll batch status:', e);
          }
          if (!stopped) timer = setTimeout(poll, 1000);
        };
        poll();
        return () => {
          stopped = true;
          if (timer) clearTimeout(timer);
        };
      }, [phase, jobInfo, graphqlURL]);

      async function startBatch() {
        if (starting) return;
        setStarting(true);
        setError('');
        try {
          const job = await startBatchTask(targetIds, {
            allowCreateNew,
            skipTagged,
          });
          setJobInfo(job);
          setPhase('running');
        } catch (e) {
          console.error('[LLMImageTag] Failed to start batch task:', e);
          setError(e?.message || String(e));
        } finally {
          setStarting(false);
        }
      }

      async function cancelBatch() {
        if (!jobInfo?.jobId) {
          setCancelled(true);
          setPhase('done');
          return;
        }
        try {
          await graphqlRequest(
            graphqlURL,
            `mutation StopJob($job_id: ID!) { stopJob(job_id: $job_id) }`,
            { job_id: jobInfo.jobId }
          );
          cancelledRef.current = true;
          setCancelled(true);
          setPhase('done');
        } catch (e) {
          setError(e?.message || String(e));
        }
      }

      function closeModal() {
        if (phase === 'running') return;
        try {
          ReactDOM.unmountComponentAtNode(container);
        } catch (e) {
          // ignore unmount errors
        }
        container.remove();
      }

      const total = status?.total ?? targetIds.length;
      const done = status?.done ?? 0;
      const current = status?.current;
      const percent =
        jobState?.progress != null && phase === 'running' && !status
          ? Math.max(0, Math.min(1, Number(jobState.progress))) * 100
          : total > 0
            ? Math.min(100, (done / total) * 100)
            : status?.finished
              ? 100
              : 0;
      const progressLabel = status?.finished
        ? 'Finished'
        : current != null
          ? `Processing image ${current}...`
          : phase === 'running'
            ? 'Starting batch job...'
            : '';

      let body = null;
      if (phase === 'confirm') {
        body = React.createElement(
          React.Fragment,
          null,
          React.createElement(
            'p',
            null,
            `This will automatically tag ${targetIds.length} images with LLM-suggested tags.`
          ),
          React.createElement(
            'p',
            { className: 'text-muted' },
            'Tags are applied directly to the database without per-item review. The batch runs as a background job; you can cancel it from this dialog or close the browser tab.'
          ),
          React.createElement(Form.Check, {
            type: 'checkbox',
            id: 'llm-image-tag-batch-allow-create',
            label:
              'Allow creating new tags (when off, only existing tags and aliases are applied)',
            checked: allowCreateNew,
            onChange: (e) => setAllowCreateNew(!!e.target.checked),
          }),
          React.createElement(Form.Check, {
            type: 'checkbox',
            id: 'llm-image-tag-batch-skip-tagged',
            label:
              'Skip already-tagged images (only process images with no tags)',
            checked: skipTagged,
            onChange: (e) => setSkipTagged(!!e.target.checked),
          }),
          error
            ? React.createElement(
                'div',
                { className: 'alert alert-danger mt-3', role: 'alert' },
                error
              )
            : null
        );
      } else if (phase === 'running') {
        body = React.createElement(
          React.Fragment,
          null,
          React.createElement(
            'div',
            { className: 'd-flex align-items-center mb-3' },
            React.createElement(Spinner, {
              animation: 'border',
              role: 'status',
              className: 'mr-3',
            }),
            React.createElement('span', null, progressLabel || 'Running batch job...')
          ),
          React.createElement(
            'div',
            { className: 'progress mb-2' },
            React.createElement('div', {
              className: 'progress-bar',
              role: 'progressbar',
              style: { width: `${percent}%` },
              'aria-valuenow': Math.round(percent),
              'aria-valuemin': 0,
              'aria-valuemax': 100,
            })
          ),
          React.createElement(
            'div',
            { className: 'small text-muted' },
            `${status?.done ?? 0} / ${status?.total ?? targetIds.length} done`
          ),
          React.createElement(
            'div',
            { className: 'mt-2 small' },
            `Applied: ${status?.applied ?? 0} · Skipped: ${status?.skipped ?? 0} · Failed: ${status?.failed ?? 0}`
          ),
          error
            ? React.createElement(
                'div',
                { className: 'alert alert-danger mt-3', role: 'alert' },
                error
              )
            : null
        );
      } else {
        const finalStatus = status || {};
        const createdTags = Array.isArray(finalStatus.created_tags)
          ? finalStatus.created_tags
          : [];
        const errors = Array.isArray(finalStatus.errors)
          ? finalStatus.errors
          : [];
        body = React.createElement(
          React.Fragment,
          null,
          cancelled
            ? React.createElement(
                'div',
                { className: 'alert alert-warning', role: 'status' },
                'Batch tagging was cancelled. Partial results may have been applied.'
              )
            : null,
          error
            ? React.createElement(
                'div',
                { className: 'alert alert-danger', role: 'alert' },
                error
              )
            : null,
          React.createElement(
            'div',
            { className: 'mb-2' },
            `Total: ${finalStatus.total ?? targetIds.length} · Done: ${finalStatus.done ?? 0}`
          ),
          React.createElement(
            'div',
            { className: 'mb-2' },
            `Applied: ${finalStatus.applied ?? 0} · Skipped: ${finalStatus.skipped ?? 0} · Failed: ${finalStatus.failed ?? 0}`
          ),
          createdTags.length
            ? React.createElement(
                'div',
                { className: 'mb-2' },
                React.createElement('strong', null, 'Created tags: '),
                createdTags.join(', ')
              )
            : null,
          errors.length
            ? React.createElement(
                'div',
                { className: 'mb-2' },
                React.createElement('strong', null, 'Errors:'),
                React.createElement(
                  'ul',
                  { className: 'mb-0 small' },
                  errors.map((item, idx) =>
                    React.createElement(
                      'li',
                      { key: `${item.id}-${idx}` },
                      `#${item.id}: ${item.error}`
                    )
                  )
                )
              )
            : null,
          finalStatus.error
            ? React.createElement(
                'div',
                { className: 'alert alert-danger mt-2', role: 'alert' },
                String(finalStatus.error)
              )
            : null
        );
      }

      const footer =
        phase === 'confirm'
          ? React.createElement(
              React.Fragment,
              null,
              React.createElement(
                Button,
                { variant: 'secondary', onClick: closeModal, disabled: starting },
                'Cancel'
              ),
              React.createElement(
                Button,
                { variant: 'primary', onClick: startBatch, disabled: starting },
                starting ? 'Starting...' : 'Start Tagging'
              )
            )
          : phase === 'running'
            ? React.createElement(
                Button,
                { variant: 'danger', onClick: cancelBatch },
                'Cancel Job'
              )
            : React.createElement(
                Button,
                { variant: 'primary', onClick: closeModal },
                'Close'
              );

      return React.createElement(
        Modal,
        {
          show: true,
          onHide: closeModal,
          backdrop: phase === 'running' ? 'static' : true,
          keyboard: phase !== 'running',
          className: 'llm-image-tag-batch-modal-wrapper',
          dialogClassName: 'llm-image-tag-batch-modal-dialog',
        },
        React.createElement(
          Modal.Header,
          { closeButton: phase !== 'running' },
          React.createElement(Modal.Title, null, 'Auto-tag images (LLM)')
        ),
        React.createElement(Modal.Body, null, body),
        React.createElement(Modal.Footer, null, footer)
      );
    }

    try {
      ReactDOM.render(React.createElement(BatchModal), container);
    } catch (e) {
      console.error('[LLMImageTag] Failed to render batch modal:', e);
      try {
        ReactDOM.unmountComponentAtNode(container);
      } catch (err) {
        // ignore unmount errors
      }
      container.remove();
      alert(
        `LLM Image Tag: failed to render batch dialog. ${e?.message || String(e)}`
      );
      return false;
    }
    return true;
  }

  function createBatchMenuItem(menuEl) {
    if (!menuEl) return;
    const existing = document.getElementById(BATCH_MENU_ITEM_ID);
    if (existing) {
      if (menuEl.contains(existing)) return;
      existing.remove();
    }
    const item = document.createElement('button');
    item.id = BATCH_MENU_ITEM_ID;
    item.type = 'button';
    item.className = 'dropdown-item bg-secondary text-white';
    item.textContent = 'Auto-tag images (LLM)…';
    item.addEventListener('click', function (ev) {
      ev.preventDefault();
      try {
        const ids = collectImageTargetIds();
        if (!ids.length) {
          alert('LLM Image Tag: no images found on this page to tag.');
        } else {
          openBatchModal(ids);
        }
      } catch (e) {
        console.error('[LLMImageTag] Failed to collect batch images:', e);
        alert('LLM Image Tag: failed to collect images for batch tagging.');
      }
      closeDropdown(menuEl);
    });
    item.style.cursor = 'pointer';

    const items = Array.from(menuEl.querySelectorAll('.dropdown-item'));
    const defaultThumbItem = items.find((el) => {
      const text = (el.textContent || '').trim().toLowerCase();
      return text.includes('generate default thumbnail');
    });
    if (defaultThumbItem?.parentElement === menuEl) {
      defaultThumbItem.insertAdjacentElement('afterend', item);
    } else {
      const deleteItem = items.find((el) => {
        const text = (el.textContent || '').trim().toLowerCase();
        return text.includes('delete');
      });
      if (deleteItem?.parentElement === menuEl) {
        menuEl.insertBefore(item, deleteItem);
      } else {
        menuEl.appendChild(item);
      }
    }
  }

  function findListOperationsMenu() {
    return document.querySelector('.image-list-operations-dropdown');
  }

  function mountBatchIfPossible() {
    try {
      if (!isImageListPage()) return false;
      const menuEl = findListOperationsMenu();
      if (!menuEl) return false;
      createBatchMenuItem(menuEl);
      return true;
    } catch (e) {
      console.error('[LLMImageTag] Failed to mount batch menu item:', e);
      return false;
    }
  }

  function openTagModal(imageId) {
    const PluginApi = window.PluginApi;
    if (!PluginApi?.React || !PluginApi?.ReactDOM) {
      alert('LLM Image Tag: PluginApi is not available in this UI context.');
      return false;
    }
    if (!PluginApi?.libraries?.Bootstrap) {
      alert('LLM Image Tag: Bootstrap components are not available.');
      return false;
    }

    const React = PluginApi.React;
    const ReactDOM = PluginApi.ReactDOM;
    const { Modal, Button, Form, Spinner, Badge } =
      PluginApi.libraries.Bootstrap;
    if (!Modal || !Button || !Form || !Spinner || !Badge) {
      alert('LLM Image Tag: Required UI components are missing.');
      return false;
    }

    const container = document.createElement('div');
    container.className = 'llm-tag-modal-container';
    document.body.appendChild(container);

    if (!document.getElementById('llm-tag-modal-styles')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'llm-tag-modal-styles';
      styleEl.textContent =
        '.llm-tag-modal-wrapper { pointer-events: none !important; }' +
        '.llm-tag-modal-dialog { pointer-events: auto; }' +
        '@media (min-width: 1200px) {' +
        '  .llm-tag-modal-dialog {' +
        '    position: fixed !important;' +
        '    left: 0 !important;' +
        '    top: 0 !important;' +
        '    margin: 0 !important;' +
        '    transform: none !important;' +
        '    width: 450px !important;' +
        '    max-width: 450px !important;' +
        '    height: calc(100vh - 4rem) !important;' +
        '    display: flex !important;' +
        '    flex-direction: column !important;' +
        '  }' +
        '  .llm-tag-modal-dialog .modal-content {' +
        '    height: 100%;' +
        '    display: flex;' +
        '    flex-direction: column;' +
        '    border-radius: 0;' +
        '  }' +
        '  .llm-tag-modal-dialog .modal-body {' +
        '    overflow-y: auto;' +
        '    flex: 1;' +
        '  }' +
        '}' +
        '@media (max-width: 1199px) {' +
        '  .llm-tag-modal-dialog {' +
        '    position: fixed !important;' +
        '    bottom: 0 !important;' +
        '    left: 0 !important;' +
        '    right: 0 !important;' +
        '    margin: 0 !important;' +
        '    transform: none !important;' +
        '    max-height: 50vh !important;' +
        '  }' +
        '  .llm-tag-modal-dialog .modal-content {' +
        '    border-radius: 0.5rem 0.5rem 0 0;' +
        '  }' +
        '  .llm-tag-modal-dialog .modal-body {' +
        '    overflow-y: auto;' +
        '    max-height: calc(50vh - 120px);' +
        '  }' +
        '}';
      document.head.appendChild(styleEl);
    }

    function TagModal() {
      const { useCallback, useEffect, useMemo, useRef, useState } = React;
      let Toast = null;
      try {
        Toast = PluginApi.hooks?.useToast ? PluginApi.hooks.useToast() : null;
      } catch (e) {
        Toast = null;
      }
      const [loading, setLoading] = useState(true);
      const [applying, setApplying] = useState(false);
      const [error, setError] = useState('');
      const [suggestions, setSuggestions] = useState([]);
      const [selected, setSelected] = useState([]);
      const [reasoning, setReasoning] = useState('');
      const [output, setOutput] = useState('');
      const [showReasoning, setShowReasoning] = useState(false);
      const streamBoxRef = useRef(null);
      const autoScrollRef = useRef(true);
      const jobIdRef = useRef(null);

      const handleStreamScroll = useCallback(() => {
        const el = streamBoxRef.current;
        if (!el) return;
        autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
      }, []);

      const graphqlURL = useMemo(() => getGraphqlURL(), []);

      useEffect(() => {
        let cancelled = false;
        async function load() {
          setLoading(true);
          setError('');
          try {
            const autoDeselectNew = isTruthySetting(
              await fetchPluginSettingValue(
                graphqlURL,
                PLUGIN_IDS,
                'autoDeselectNew'
              )
            );
            const job = await runTag(imageId);
            if (job?.jobId) jobIdRef.current = job.jobId;
            if (!job?.pluginId || !job?.requestId) {
              throw new Error('Failed to queue LLM tagging task.');
            }
            if (job.jobId) {
              let jobDone = false;
              const streamPoll = pollStreamResults(
                job.pluginId,
                imageId,
                job.requestId,
                () => cancelled,
                (r, o) => {
                  if (!cancelled) {
                    setReasoning(r);
                    setOutput(o);
                  }
                },
                () => jobDone
              );
              try {
                await waitForJobComplete(
                  graphqlURL,
                  job.jobId,
                  () => cancelled
                );
              } finally {
                // Stop stream polling once the job is in a terminal state;
                // the plugin deletes the stream file when the task finishes.
                jobDone = true;
              }
            } else {
              pollStreamResults(
                job.pluginId,
                imageId,
                job.requestId,
                () => cancelled,
                (r, o) => {
                  if (!cancelled) {
                    setReasoning(r);
                    setOutput(o);
                  }
                }
              ).catch(() => {});
            }
            const result = await waitForTagResults(
              job.pluginId,
              imageId,
              job.requestId,
              () => cancelled
            );
            const finalReasoning = (result?.reasoning || reasoning);
            const finalOutput = (result?.output || output);
            if (!cancelled) {
              setReasoning(finalReasoning);
              setOutput(finalOutput);
            }
            if (result?.error) {
              throw new Error(result.error);
            }
            const tagNames = (result?.tags || [])
              .map((t) => (t || '').trim())
              .filter((t) => t);
            if (!tagNames.length) {
              throw new Error('No tags returned from LLM task.');
            }
            const enriched = [];
            for (const name of tagNames) {
              const match = await findTagMatch(graphqlURL, name);
              const aliasMatch = !match.exact && match.alias;
              if (aliasMatch) {
                console.error('[LLMImageTag] Alias match resolved:', {
                  name,
                  aliasOwner: match.alias.name,
                  aliasOwnerId: match.alias.id,
                });
                continue;
              }
              enriched.push({
                uid: `${name}::${match.exact?.id || 'new'}::${enriched.length}`,
                name,
                existingId: match.exact?.id || null,
                aliasOwnerId: null,
                aliasOwnerName: null,
                isAlias: false,
              });
            }
            if (cancelled) return;
            setSuggestions(enriched);
            setSelected(
              autoDeselectNew
                ? enriched.filter((t) => t.existingId).map((t) => t.uid)
                : enriched.map((t) => t.uid)
            );
            console.error('[LLMImageTag] Suggestions loaded:', enriched);
          } catch (e) {
            if (cancelled) return;
            setError(e?.message || String(e));
          } finally {
            if (!cancelled) setLoading(false);
          }
        }

        load();
        return () => {
          cancelled = true;
        };
      }, [graphqlURL]);

      useEffect(() => {
        const el = streamBoxRef.current;
        if (!el || !autoScrollRef.current) return;
        requestAnimationFrame(() => {
          const recheck = streamBoxRef.current;
          if (!recheck) return;
          recheck.scrollTop = recheck.scrollHeight;
        });
      }, [reasoning, output]);

      function toggleSelected(uid) {
        setSelected((prev) => {
          if (prev.includes(uid)) {
            return prev.filter((t) => t !== uid);
          }
          return prev.concat([uid]);
        });
      }

      async function applyTags() {
        if (!selected.length) {
          Toast?.info?.('No tags selected');
          return;
        }
        setApplying(true);
        setError('');
        try {
          const currentTagIds = await findImageTagIds(graphqlURL, imageId);
          const tagIds = currentTagIds.slice();
          console.error('[LLMImageTag] Current image tags:', currentTagIds);
          console.error('[LLMImageTag] Selected tags:', selected);
          for (const suggestion of suggestions) {
            if (!selected.includes(suggestion.uid)) continue;
            let tagId = suggestion.existingId;
            if (!tagId) {
              console.error('[LLMImageTag] Creating tag:', suggestion.name);
              const created = await createTagSafe(graphqlURL, suggestion.name, {
                id: suggestion.aliasOwnerId,
                name: suggestion.aliasOwnerName,
              });
              tagId = created.id;
              console.error('[LLMImageTag] Created tag:', {
                name: suggestion.name,
                id: tagId,
                created: created.created,
              });
            }
            console.error('[LLMImageTag] Using tag:', {
              name: suggestion.name,
              id: tagId,
            });
            if (tagId && !tagIds.includes(tagId)) {
              tagIds.push(tagId);
            }
          }
          const deduped = Array.from(new Set(tagIds));
          console.error('[LLMImageTag] Final tag id list:', deduped);
          await updateImageTags(graphqlURL, imageId, deduped);
          const after = await findImageTagIds(graphqlURL, imageId);
          console.error('[LLMImageTag] Tags after update:', after);
          Toast?.success?.('Tags applied');
          onClose();
        } catch (e) {
          setError(e?.message || String(e));
          Toast?.error?.(e);
        } finally {
          setApplying(false);
        }
      }

      const empty = !loading && !suggestions.length;

      async function handleClose() {
        if (jobIdRef.current) {
          try {
            await graphqlRequest(graphqlURL, `
              mutation StopJob($job_id: ID!) { stopJob(job_id: $job_id) }
            `, { job_id: jobIdRef.current });
          } catch (e) {
            // ignore stop errors — job may already be finished
          }
        }
        onClose();
      }

      return (
        React.createElement(
          Modal,
          { show: true, onHide: handleClose, backdrop: false, keyboard: false, className: 'llm-tag-modal-wrapper', dialogClassName: 'llm-tag-modal-dialog' },
          React.createElement(
            Modal.Header,
            { closeButton: true },
            React.createElement(Modal.Title, null, 'LLM Suggested Tags')
          ),
          React.createElement(
            Modal.Body,
            null,
            loading
              ? React.createElement(
                  'div',
                  null,
                  React.createElement(
                    'div',
                    { className: 'd-flex align-items-center mb-3' },
                    React.createElement(Spinner, {
                      animation: 'border',
                      role: 'status',
                      className: 'mr-3',
                    }),
                    React.createElement(
                      'span',
                      null,
                      'Running LLM task...'
                    )
                  ),
                  (reasoning || output)
                    ? React.createElement(
                        'div',
                        {
                          ref: streamBoxRef,
                          onScroll: handleStreamScroll,
                          className: 'border rounded p-2 mb-3',
                          style: {
                            maxHeight: '300px',
                            overflowY: 'auto',
                            background: '#1a1a2e',
                            fontFamily:
                              'monospace',
                            fontSize: '0.85rem',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            color: '#c0c0c0',
                          },
                        },
                        reasoning
                          ? React.createElement(
                              'div',
                              { style: { color: '#8888cc' } },
                              React.createElement(
                                'strong',
                                null,
                                'Thinking...'
                              ),
                              React.createElement('br'),
                              reasoning
                            )
                          : null,
                        output
                          ? React.createElement(
                              'div',
                              {
                                style: {
                                  marginTop: reasoning ? '0.5rem' : '0',
                                  borderTop: reasoning
                                    ? '1px solid #444'
                                    : 'none',
                                  paddingTop: reasoning ? '0.5rem' : '0',
                                  color: '#a0d0a0',
                                },
                              },
                              reasoning
                                ? React.createElement(
                                    'strong',
                                    null,
                                    'Output:'
                                  )
                                : null,
                              reasoning ? React.createElement('br') : null,
                              output
                            )
                          : null
                      )
                    : null
                )
              : null,
            error
              ? React.createElement(
                  'div',
                  { className: 'text-danger mb-3' },
                  error
                )
              : null,
            empty
              ? React.createElement(
                  'div',
                  { className: 'text-muted' },
                  'No tag suggestions available.'
                )
              : null,
            !loading && suggestions.length
              ? React.createElement(
                  'div',
                  null,
                  React.createElement(
                    'div',
                    { className: 'mb-2 d-flex align-items-center' },
                    React.createElement(
                      Button,
                      {
                        variant: 'secondary',
                        size: 'sm',
                        className: 'mr-2',
                        onClick: () =>
                          setSelected(suggestions.map((t) => t.uid)),
                      },
                      'Select all'
                    ),
                    React.createElement(
                      Button,
                      {
                        variant: 'secondary',
                        size: 'sm',
                        className: 'mr-2',
                        onClick: () =>
                          setSelected(
                            suggestions
                              .filter((t) => t.existingId)
                              .map((t) => t.uid)
                          ),
                      },
                      'Deselect new'
                    ),
                    React.createElement(
                      Button,
                      {
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => setSelected([]),
                      },
                      'Clear'
                    )
                  ),
                  suggestions.map((t) =>
                    React.createElement(
                      Form.Check,
                      {
                        key: t.uid,
                        type: 'checkbox',
                        className: 'mb-2',
                        checked: selected.includes(t.uid),
                        onChange: () => toggleSelected(t.uid),
                        label: React.createElement(
                          'span',
                          null,
                          t.name,
                          t.existingId
                            ? React.createElement(
                                Badge,
                                { variant: 'secondary', className: 'ml-2' },
                                t.isAlias && t.aliasOwnerName
                                  ? `alias of ${t.aliasOwnerName}`
                                  : 'existing'
                              )
                            : React.createElement(
                                Badge,
                                { variant: 'secondary', className: 'ml-2' },
                                'new'
                              )
                        ),
                      }
                    )
                  )
                )
              : null,
            !loading && (reasoning || output)
              ? React.createElement(
                  'div',
                  { className: 'mt-3' },
                  React.createElement(
                    Button,
                    {
                      variant: 'link',
                      size: 'sm',
                      className: 'p-0',
                      onClick: () => setShowReasoning(!showReasoning),
                      style: { textDecoration: 'none' },
                    },
                    showReasoning
                      ? 'Hide thinking/output'
                      : 'Show thinking/output'
                  ),
                  showReasoning
                    ? React.createElement(
                        'div',
                        {
                          className: 'border rounded p-2 mt-1',
                          style: {
                            maxHeight: '300px',
                            overflowY: 'auto',
                            background: '#1a1a2e',
                            fontFamily: 'monospace',
                            fontSize: '0.85rem',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            color: '#c0c0c0',
                          },
                        },
                        reasoning
                          ? React.createElement(
                              'div',
                              { style: { color: '#8888cc' } },
                              React.createElement(
                                'strong',
                                null,
                                'Thinking:'
                              ),
                              React.createElement('br'),
                              reasoning
                            )
                          : null,
                        output
                          ? React.createElement(
                              'div',
                              {
                                style: {
                                  marginTop: reasoning ? '0.5rem' : '0',
                                  borderTop: reasoning
                                    ? '1px solid #444'
                                    : 'none',
                                  paddingTop: reasoning ? '0.5rem' : '0',
                                  color: '#a0d0a0',
                                },
                              },
                              reasoning
                                ? React.createElement(
                                    'strong',
                                    null,
                                    'Output:'
                                  )
                                : null,
                              reasoning ? React.createElement('br') : null,
                              output
                            )
                          : null
                      )
                    : null
                )
              : null
          ),
          React.createElement(
            Modal.Footer,
            null,
            React.createElement(
              Button,
              { variant: 'secondary', onClick: handleClose, disabled: applying },
              'Cancel'
            ),
            React.createElement(
              Button,
              {
                variant: 'primary',
                onClick: applyTags,
                disabled: applying || loading || !selected.length,
              },
              applying ? 'Applying...' : 'Apply Tags'
            )
          )
        )
      );
    }

    function onClose() {
      ReactDOM.unmountComponentAtNode(container);
      container.remove();
    }

    try {
      ReactDOM.render(React.createElement(TagModal), container);
    } catch (e) {
      console.error('[LLMImageTag] Failed to render modal:', e);
      alert(
        `LLM Image Tag: failed to render modal. ${e?.message || String(e)}`
      );
      onClose();
      return false;
    }
    return true;
  }

  function closeDropdown(menuEl) {
    const dropdown = menuEl?.closest('.dropdown');
    menuEl?.classList.remove('show');
    dropdown?.classList.remove('show');
  }

  function createMenuItem(menuEl) {
    if (!menuEl) return;
    const existing = document.getElementById(MENU_ITEM_ID);
    if (existing) {
      if (menuEl.contains(existing)) return;
      existing.remove();
    }

    const item = document.createElement('button');
    item.id = MENU_ITEM_ID;
    item.type = 'button';
    item.className = 'dropdown-item bg-secondary text-white';
    item.textContent = 'Tag image (LLM)';
    item.addEventListener('click', function (ev) {
      ev.preventDefault();
      console.error('[LLMImageTag] Menu item clicked');
      const imageId = getImageIdFromURL();
      if (!imageId) {
        alert('LLM Image Tag: could not determine image id from URL.');
        return;
      }
      if (!openTagModal(imageId)) {
        runTag(imageId);
      }
      closeDropdown(menuEl);
    });
    item.style.cursor = 'pointer';

    const items = Array.from(menuEl.querySelectorAll('.dropdown-item'));
    const defaultThumbItem = items.find((el) => {
      const text = (el.textContent || '').trim().toLowerCase();
      return text.includes('generate default thumbnail');
    });
    if (defaultThumbItem?.parentElement === menuEl) {
      defaultThumbItem.insertAdjacentElement('afterend', item);
    } else {
      const deleteItem = items.find((el) => {
        const text = (el.textContent || '').trim().toLowerCase();
        return text.includes('delete');
      });
      if (deleteItem?.parentElement === menuEl) {
        menuEl.insertBefore(item, deleteItem);
      } else {
        menuEl.appendChild(item);
      }
    }
  }

  function findOperationsMenu() {
    const toggle = document.getElementById(OPERATIONS_TOGGLE_ID);
    if (!toggle) return null;
    const dropdown = toggle.closest('.dropdown');
    if (!dropdown) return null;
    const menuEl = dropdown.querySelector('.dropdown-menu');
    if (!menuEl) return null;
    return menuEl;
  }

  function mountIfPossible() {
    if (!getImageIdFromURL()) return false;
    const menuEl = findOperationsMenu();
    if (!menuEl) return false;
    createMenuItem(menuEl);
    return true;
  }

  if (typeof window.registerTask === 'function') {
    window.registerTask({
      name: 'Tag image (LLM)',
      description: 'Tag the current image using a vision LLM',
      icon: 'fa-tags',
      handler: async () => {
        const imageId = getImageIdFromURL();
        if (!imageId) {
          alert('LLM Image Tag: could not determine image id from URL.');
          return;
        }
        if (!openTagModal(imageId)) {
          await runTag(imageId);
        }
      },
    });
    console.error('[LLMImageTag] Task registered via registerTask');
  } else {
    mountIfPossible();
  }

  mountBatchIfPossible();
  const observer = new MutationObserver((mutationsList) => {
    let anyElementAdded = false;
    let batchItemChanged = false;
    let needsDetail = false;
    for (const mutation of mutationsList) {
      for (const addedNode of mutation.addedNodes) {
        if (addedNode.nodeType !== Node.ELEMENT_NODE) continue;
        anyElementAdded = true;
        if (
          typeof window.registerTask !== 'function' &&
          (addedNode.id === OPERATIONS_TOGGLE_ID ||
            addedNode.querySelector?.(`#${OPERATIONS_TOGGLE_ID}`) ||
            addedNode.classList?.contains('dropdown-menu'))
        ) {
          needsDetail = true;
        }
      }
      for (const removedNode of mutation.removedNodes) {
        if (
          removedNode.nodeType === Node.ELEMENT_NODE &&
          (removedNode.id === BATCH_MENU_ITEM_ID ||
            removedNode.querySelector?.(`#${BATCH_MENU_ITEM_ID}`))
        ) {
          batchItemChanged = true;
        }
      }
    }
    if (needsDetail) mountIfPossible();
    if (anyElementAdded || batchItemChanged) mountBatchIfPossible();
  });
  observer.observe(document.body, { childList: true, subtree: true });

  console.error('[LLMImageTag] UI script initialized');
})();
