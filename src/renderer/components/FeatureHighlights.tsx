import React, { type FC } from 'react'
import { Dialog, DialogTitle, DialogContent, DialogActions, Button, Box, Typography, Card, CardContent, Stack, Chip } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import StarIcon from '@mui/icons-material/Star'
import NavigateNextIcon from '@mui/icons-material/NavigateNext'
import NavigateBeforeIcon from '@mui/icons-material/NavigateBefore'
import { useAppStore } from '../store/app-store'

interface Feature {
  id: string
  version: string
  title: string
  description: string
  category: 'new' | 'improved' | 'fixed'
  details: string[]
  icon: string
}

export const FeatureHighlights: FC = () => {
  const { featureHighlightsOpen, setFeatureHighlightsOpen, markFeatureHighlightShown, featureHighlightsShown } = useAppStore()
  const [currentIndex, setCurrentIndex] = React.useState(0)

  const features: Feature[] = [
    {
      id: 'v0.7.5-ooxml',
      version: '0.7.5',
      title: 'Native OOXML Backend',
      category: 'new',
      description: 'Source-pinned DOCX editing, style/theme inheritance, body tabs, and rich section stories',
      details: [
        'Byte-preserving DOCX saves for untouched package parts',
        'Explicit body tab stops (left, center, right, decimal, bar) and leaders',
        'Multi-section headers/footers with link/unlink and rich story editing',
        'Canonical rich comments and nested tracked-revision review',
        'Measured Print Preview with explicit layout-fit gating'
      ],
      icon: '📄'
    },
    {
      id: 'v0.7.5-agent-vcs',
      version: '0.7.5',
      title: 'AI Agent, MCP & Git-Backed VCS',
      category: 'improved',
      description: 'Review-first AI editing, local memory controls, and per-document Git history',
      details: [
        'Structured agent proposals reviewed before modifying the document',
        'Live and standalone local MCP support for external agents',
        'Git-backed commits, branches, unified diffs, and package restore',
        'Ordered crash-recovery log for unsaved edits'
      ],
      icon: '🤖'
    }
  ]

  const unshownFeatures = features.filter((f) => !featureHighlightsShown.includes(f.id))

  React.useEffect(() => {
    if (featureHighlightsOpen && unshownFeatures.length > 0) {
      setCurrentIndex(0)
    }
  }, [featureHighlightsOpen, unshownFeatures])

  if (!featureHighlightsOpen || unshownFeatures.length === 0) {
    return null
  }

  const currentFeature = unshownFeatures[currentIndex]

  const handleNext = () => {
    markFeatureHighlightShown(currentFeature.id)
    if (currentIndex < unshownFeatures.length - 1) {
      setCurrentIndex(currentIndex + 1)
    } else {
      setFeatureHighlightsOpen(false)
    }
  }

  const handlePrev = () => {
    if (currentIndex > 0) {
      setCurrentIndex(currentIndex - 1)
    }
  }

  const handleClose = () => {
    markFeatureHighlightShown(currentFeature.id)
    setFeatureHighlightsOpen(false)
  }

  const categoryColors = {
    new: 'success',
    improved: 'info',
    fixed: 'warning'
  } as const

  return (
    <Dialog open={featureHighlightsOpen} onClose={handleClose} fullWidth sx={{ maxWidth: "sm" }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <StarIcon sx={{ color: 'warning.main' }} />
        What's New in Lexicon {currentFeature.version}
      </DialogTitle>

      <DialogContent sx={{ pt: 2 }}>
        <Card sx={{ backgroundColor: 'action.hover', border: '2px solid', borderColor: 'primary.light' }}>
          <CardContent>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 1.5 }}>
              <Typography sx={{ fontSize: 40 }}>{currentFeature.icon}</Typography>
              <Box>
                <Typography variant="h6" sx={{ fontWeight: 700, fontSize: 16 }}>
                  {currentFeature.title}
                </Typography>
                <Chip
                  label={currentFeature.category.toUpperCase()}
                  size="small"
                  color={categoryColors[currentFeature.category]}
                  variant="outlined"
                  sx={{ mt: 0.5, height: 20, fontSize: 12 }}
                />
              </Box>
            </Box>

            <Typography variant="body2" sx={{ mb: 2, fontSize: 12 }}>
              {currentFeature.description}
            </Typography>

            <Typography variant="caption" sx={{ fontSize: 12, textTransform: 'uppercase', display: 'block', mb: 0.75, fontWeight: 600 }}>
              Key Features
            </Typography>

            <Stack spacing={0.5}>
              {currentFeature.details.map((detail, idx) => (
                <Box key={idx} sx={{ display: 'flex', gap: 0.75, alignItems: 'flex-start' }}>
                  <Typography sx={{ color: 'success.main', fontWeight: 700, fontSize: 12, mt: 0.25 }}>✓</Typography>
                  <Typography variant="caption" sx={{ fontSize: 12, lineHeight: 1.4 }}>
                    {detail}
                  </Typography>
                </Box>
              ))}
            </Stack>
          </CardContent>
        </Card>

        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 2, textAlign: 'center', fontSize: 12 }}>
          Feature {currentIndex + 1} of {unshownFeatures.length}
        </Typography>
      </DialogContent>

      <DialogActions>
        <Button onClick={handleClose} size="small">
          Skip All
        </Button>
        <Box sx={{ flex: 1 }} />
        <Button
          onClick={handlePrev}
          size="small"
          disabled={currentIndex === 0}
          startIcon={<NavigateBeforeIcon />}
        >
          Back
        </Button>
        <Button
          onClick={handleNext}
          variant="contained"
          size="small"
          endIcon={currentIndex === unshownFeatures.length - 1 ? <CloseIcon /> : <NavigateNextIcon />}
        >
          {currentIndex === unshownFeatures.length - 1 ? 'Done' : 'Next'}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
