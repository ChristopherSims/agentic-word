import assert from 'node:assert/strict'

// Range/font geometry can pass while an overflow box clips underscore ink.
// Inspect real screenshot pixels inside the owned horizontal gap instead.
export async function assertUnderscoreTabInk(page, selector) {
  const spans = page.locator(`${selector}[data-word-body-tab-leader="underscore"]`)
  const results = []
  for (let index = 0; index < await spans.count(); index++) {
    const span = spans.nth(index)
    await span.scrollIntoViewIfNeeded()
    const box = await span.boundingBox()
    assert(box && box.width > 4, 'Underscore gap must have measurable width')
    const padding = await span.evaluate(element => {
      const style = getComputedStyle(element)
      const scale = element.getBoundingClientRect().width / parseFloat(style.width)
      return Math.ceil(parseFloat(style.fontSize) * (Number.isFinite(scale) ? scale : 1))
    })
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    const x = Math.max(0, Math.ceil(box.x + 2))
    const y = Math.max(0, Math.floor(box.y - padding))
    const width = Math.min(Math.floor(box.width - 4), viewport.width - x)
    const height = Math.min(Math.ceil(box.height + 2 * padding), viewport.height - y)
    assert(width > 0 && height > 0)
    const image = await page.screenshot({ clip: { x, y, width, height } })
    const ink = await page.evaluate(async data => {
      const image = new Image()
      image.src = `data:image/png;base64,${data}`
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width; canvas.height = image.height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Screenshot ink measurement unavailable')
      context.drawImage(image, 0, 0)
      const pixels = context.getImageData(0, 0, image.width, image.height).data
      let columns = 0
      for (let x = 0; x < image.width; x++) {
        for (let y = 0; y < image.height; y++) {
          const offset = (y * image.width + x) * 4
          if (pixels[offset] < 128 && pixels[offset + 1] < 128 && pixels[offset + 2] < 128) {
            columns++; break
          }
        }
      }
      return { columns, width: image.width, fraction: columns / image.width }
    }, image.toString('base64'))
    assert(ink.fraction >= 0.5, `Underscore stroke is not visibly painted: ${JSON.stringify(ink)}`)
    results.push(ink)
  }
  return results
}

// Solid-rule proof: nearly every interior column must contain a continuous
// dark stroke at least two physical pixels tall (at the supported >=1 scales).
export async function assertHeavyTabInk(page, selector) {
  const spans = page.locator(`${selector}[data-word-body-tab-leader="heavy"]`)
  const results = []
  assert(await spans.count() > 0, 'Heavy proof must inspect at least one rule')
  for (let index = 0; index < await spans.count(); index++) {
    const span = spans.nth(index)
    await span.scrollIntoViewIfNeeded()
    const box = await span.boundingBox()
    assert(box && box.width > 4 && box.height >= 2, 'Heavy rule gap must be measurable')
    const x = Math.ceil(box.x + 2), y = Math.floor(box.y)
    const image = await page.screenshot({ clip: {
      x, y, width: Math.floor(box.x + box.width - 2) - x, height: Math.ceil(box.y + box.height) - y
    } })
    const ink = await page.evaluate(async data => {
      const image = new Image()
      image.src = `data:image/png;base64,${data}`
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width; canvas.height = image.height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Screenshot ink measurement unavailable')
      context.drawImage(image, 0, 0)
      const pixels = context.getImageData(0, 0, image.width, image.height).data
      let columns = 0
      for (let x = 0; x < image.width; x++) {
        let consecutive = 0
        for (let y = 0; y < image.height; y++) {
          const offset = (y * image.width + x) * 4
          const dark = pixels[offset] < 128 && pixels[offset + 1] < 128 && pixels[offset + 2] < 128
          consecutive = dark ? consecutive + 1 : 0
          if (consecutive >= 2) { columns++; break }
        }
      }
      return { columns, width: image.width, fraction: columns / image.width }
    }, image.toString('base64'))
    assert(ink.fraction >= 0.95, `Heavy rule is not visibly continuous and thick: ${JSON.stringify(ink)}`)
    results.push(ink)
  }
  return results
}