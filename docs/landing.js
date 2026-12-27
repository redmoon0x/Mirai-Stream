(function () {
  'use strict';

  // Mobile navigation toggle
  const toggle = document.querySelector('.nav-toggle');
  const mobileNav = document.getElementById('mobile-nav');

  function setMenuOpen(open) {
    if (!toggle || !mobileNav) return;
    toggle.setAttribute('aria-expanded', String(open));
    mobileNav.hidden = !open;
  }

  if (toggle && mobileNav) {
    toggle.addEventListener('click', () => {
      const isOpen = toggle.getAttribute('aria-expanded') === 'true';
      setMenuOpen(!isOpen);
    });

    mobileNav.querySelectorAll('a').forEach(link => {
      link.addEventListener('click', () => setMenuOpen(false));
    });

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
        setMenuOpen(false);
        toggle.focus();
      }
    });

    window.addEventListener('resize', () => {
      if (window.innerWidth > 820 && toggle.getAttribute('aria-expanded') === 'true') {
        setMenuOpen(false);
      }
    });
  }

  // Interactive screenshot filter tabs
  const tabs = Array.from(document.querySelectorAll('[data-shot-filter]'));
  const grid = document.querySelector('[data-shot-grid]');
  const items = Array.from(document.querySelectorAll('[data-shot-id]'));

  function applyShotFilter(filter) {
    tabs.forEach(tab => {
      const active = tab.dataset.shotFilter === filter;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    if (grid) {
      grid.classList.toggle('is-single', filter !== 'all');
    }
    items.forEach(item => {
      const show = filter === 'all' || item.dataset.shotId === filter;
      item.hidden = !show;
      if (show) item.classList.add('is-visible');
    });
  }

  if (tabs.length > 0 && items.length > 0) {
    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => applyShotFilter(tab.dataset.shotFilter));
      tab.addEventListener('keydown', event => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          const dir = event.key === 'ArrowRight' ? 1 : -1;
          const next = tabs[(idx + dir + tabs.length) % tabs.length];
          next.focus();
          applyShotFilter(next.dataset.shotFilter);
        }
      });
    });
  }

  // Subtle reveal-on-scroll animations (skipped if reduced motion is preferred)
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const targets = Array.from(document.querySelectorAll('[data-reveal]'));

  if (!reduceMotion && 'IntersectionObserver' in window && targets.length > 0) {
    document.documentElement.classList.add('reveal-ready');

    const observer = new IntersectionObserver(
      entries => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -32px 0px' }
    );

    targets.forEach(el => {
      const rect = el.getBoundingClientRect();
      if (rect.top < window.innerHeight * 0.92) {
        el.classList.add('is-visible');
      } else {
        observer.observe(el);
      }
    });
  }
})();
