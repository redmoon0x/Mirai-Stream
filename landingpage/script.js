/**
 * MIRAI STREAM LANDING PAGE - JAVASCRIPT
 * Handles form submissions, modal interactions, and smooth animations
 */

(function () {
  "use strict";

  // ===================================================================
  // CONFIGURATION
  // ===================================================================

  // REPLACE THIS URL with your Google Apps Script Web App URL
  // See GOOGLE_SHEETS_SETUP.md for instructions
  const SHEET_API_URL =
    "https://script.google.com/macros/s/AKfycbzSif5nfSlUbQiInIMKMoYef9KJbYvkSv_TF9VnTXkvORufQcKCyOihSHOESBebYhiRgw/exec";

  // Set to true to use Google Sheets, false to use localStorage demo
  const USE_GOOGLE_SHEETS = true;

  // ===================================================================
  // DOM ELEMENTS
  // ===================================================================
  const notifyForm = document.getElementById("notifyForm");
  const ctaForm = document.getElementById("ctaForm");
  const emailInput = document.getElementById("emailInput");
  const ctaEmailInput = document.getElementById("ctaEmailInput");
  const notifyBtn = document.getElementById("notifyBtn");
  const successModal = document.getElementById("successModal");
  const closeModalBtn = document.getElementById("closeModal");
  const header = document.querySelector(".header");

  // ===================================================================
  // HEADER SCROLL EFFECT
  // ===================================================================
  let lastScroll = 0;
  const handleScroll = () => {
    const currentScroll = window.pageYOffset;

    if (currentScroll > 100) {
      header.style.background = "rgba(9, 9, 11, 0.95)";
      header.style.backdropFilter = "blur(16px)";
    } else {
      header.style.background =
        "linear-gradient(180deg, rgba(9, 9, 11, 0.8) 0%, rgba(9, 9, 11, 0) 100%)";
      header.style.backdropFilter = "blur(12px)";
    }

    // Show/hide border
    const headerAfter = header.querySelector("::after");
    if (currentScroll > 50) {
      header.style.borderBottomColor = "rgba(255, 255, 255, 0.06)";
    } else {
      header.style.borderBottomColor = "transparent";
    }

    lastScroll = currentScroll;
  };

  window.addEventListener("scroll", handleScroll, { passive: true });

  // ===================================================================
  // SMOOTH SCROLLING FOR ANCHOR LINKS
  // ===================================================================
  document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
    anchor.addEventListener("click", function (e) {
      const href = this.getAttribute("href");

      // Skip if it's just "#"
      if (href === "#") {
        e.preventDefault();
        return;
      }

      const target = document.querySelector(href);

      if (target) {
        e.preventDefault();
        const headerHeight = header.offsetHeight;
        const targetPosition =
          target.getBoundingClientRect().top +
          window.pageYOffset -
          headerHeight -
          20;

        window.scrollTo({
          top: targetPosition,
          behavior: "smooth",
        });
      }
    });
  });

  // ===================================================================
  // EMAIL VALIDATION
  // ===================================================================
  const validateEmail = (email) => {
    const re =
      /^(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/;
    return re.test(String(email).toLowerCase());
  };

  // ===================================================================
  // FORM SUBMISSION HANDLER
  // ===================================================================
  const handleFormSubmit = (e, emailField) => {
    e.preventDefault();

    const email = emailField.value.trim();

    // Validate email
    if (!email) {
      showError(emailField, "Please enter your email address");
      return;
    }

    if (!validateEmail(email)) {
      showError(emailField, "Please enter a valid email address");
      return;
    }

    // Clear any previous errors
    clearError(emailField);

    // Simulate API call (replace with actual endpoint)
    submitToWaitlist(email)
      .then(() => {
        // Clear form
        emailField.value = "";

        // Show success modal
        showSuccessModal();
      })
      .catch((error) => {
        showError(emailField, "Something went wrong. Please try again.");
        console.error("Submission error:", error);
      });
  };

  // ===================================================================
  // SUBMIT TO GOOGLE SHEETS OR LOCALSTORAGE
  // ===================================================================
  const submitToWaitlist = (email) => {
    if (
      USE_GOOGLE_SHEETS &&
      SHEET_API_URL !== "YOUR_GOOGLE_APPS_SCRIPT_URL_HERE"
    ) {
      return submitToGoogleSheets(email);
    } else {
      return submitToLocalStorage(email);
    }
  };

  // ===================================================================
  // GOOGLE SHEETS SUBMISSION
  // ===================================================================
  const submitToGoogleSheets = (email) => {
    return new Promise((resolve, reject) => {
      // Prepare payload
      const payload = {
        email: email,
        timestamp: new Date().toISOString(),
      };

      // Add optional metadata as URL parameters
      const params = new URLSearchParams({
        useragent: navigator.userAgent,
        referrer: document.referrer || "Direct",
      });

      const url = `${SHEET_API_URL}?${params.toString()}`;

      // Send POST request to Google Apps Script
      fetch(url, {
        method: "POST",
        mode: "no-cors", // Google Apps Script requires no-cors
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      })
        .then(() => {
          // Note: no-cors mode means we can't read the response
          // We assume success if no error is thrown
          console.log("Email submitted to Google Sheets:", email);

          // Store locally as backup
          storeLocalBackup(email);

          resolve({ message: "Success", email });
        })
        .catch((error) => {
          console.error("Google Sheets submission error:", error);

          // Fallback to localStorage
          console.log("Falling back to localStorage...");
          return submitToLocalStorage(email).then(resolve).catch(reject);
        });
    });
  };

  // ===================================================================
  // LOCALSTORAGE SUBMISSION (Demo/Fallback)
  // ===================================================================
  const submitToLocalStorage = (email) => {
    return new Promise((resolve, reject) => {
      // Simulate network delay
      setTimeout(() => {
        // Store in localStorage for demo purposes
        const waitlist = JSON.parse(
          localStorage.getItem("miraiWaitlist") || "[]",
        );

        // Check if email already exists
        if (waitlist.includes(email)) {
          resolve({ message: "Already subscribed", email });
          return;
        }

        waitlist.push(email);
        localStorage.setItem("miraiWaitlist", JSON.stringify(waitlist));

        console.log("Email added to waitlist (localStorage):", email);
        resolve({ message: "Success", email });
      }, 800);
    });
  };

  // ===================================================================
  // LOCAL BACKUP STORAGE
  // ===================================================================
  const storeLocalBackup = (email) => {
    try {
      const waitlist = JSON.parse(
        localStorage.getItem("miraiWaitlist") || "[]",
      );
      if (!waitlist.includes(email)) {
        waitlist.push(email);
        localStorage.setItem("miraiWaitlist", JSON.stringify(waitlist));
      }
    } catch (e) {
      console.warn("Could not store local backup:", e);
    }
  };

  // ===================================================================
  // ERROR HANDLING
  // ===================================================================
  const showError = (inputElement, message) => {
    clearError(inputElement);

    inputElement.style.borderColor = "#ef4444";
    inputElement.setAttribute("aria-invalid", "true");

    const errorElement = document.createElement("div");
    errorElement.className = "form-error";
    errorElement.setAttribute("role", "alert");
    errorElement.style.cssText = `
      color: #ef4444;
      font-size: 0.875rem;
      margin-top: 0.5rem;
      animation: fade-in-up 0.3s ease-out;
    `;
    errorElement.textContent = message;

    inputElement.parentElement.appendChild(errorElement);

    // Auto-clear error after 5 seconds
    setTimeout(() => clearError(inputElement), 5000);
  };

  const clearError = (inputElement) => {
    inputElement.style.borderColor = "";
    inputElement.removeAttribute("aria-invalid");

    const existingError =
      inputElement.parentElement.querySelector(".form-error");
    if (existingError) {
      existingError.remove();
    }
  };

  // ===================================================================
  // SUCCESS MODAL
  // ===================================================================
  const showSuccessModal = () => {
    successModal.classList.add("is-open");
    successModal.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";

    // Focus on close button for accessibility
    setTimeout(() => {
      closeModalBtn.focus();
    }, 100);
  };

  const hideSuccessModal = () => {
    successModal.classList.remove("is-open");
    successModal.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  };

  // ===================================================================
  // EVENT LISTENERS
  // ===================================================================

  // Hero form submission
  if (notifyForm) {
    notifyForm.addEventListener("submit", (e) =>
      handleFormSubmit(e, emailInput),
    );
  }

  // CTA form submission
  if (ctaForm) {
    ctaForm.addEventListener("submit", (e) =>
      handleFormSubmit(e, ctaEmailInput),
    );
  }

  // Notify button in header
  if (notifyBtn) {
    notifyBtn.addEventListener("click", () => {
      const notifySection = document.querySelector(".hero");
      if (notifySection) {
        const headerHeight = header.offsetHeight;
        const targetPosition =
          notifySection.getBoundingClientRect().top +
          window.pageYOffset -
          headerHeight;

        window.scrollTo({
          top: targetPosition,
          behavior: "smooth",
        });

        // Focus on email input
        setTimeout(() => {
          if (emailInput) {
            emailInput.focus();
          }
        }, 500);
      }
    });
  }

  // Close modal button
  if (closeModalBtn) {
    closeModalBtn.addEventListener("click", hideSuccessModal);
  }

  // Close modal on backdrop click
  if (successModal) {
    successModal.addEventListener("click", (e) => {
      if (
        e.target === successModal ||
        e.target.classList.contains("modal-backdrop")
      ) {
        hideSuccessModal();
      }
    });
  }

  // Close modal on Escape key
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && successModal.classList.contains("is-open")) {
      hideSuccessModal();
    }
  });

  // ===================================================================
  // INTERSECTION OBSERVER FOR ANIMATIONS
  // ===================================================================
  const observerOptions = {
    threshold: 0.1,
    rootMargin: "0px 0px -100px 0px",
  };

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.style.opacity = "1";
        entry.target.style.transform = "translateY(0)";
        observer.unobserve(entry.target);
      }
    });
  }, observerOptions);

  // Observe feature cards
  document.querySelectorAll(".feature-card").forEach((card, index) => {
    card.style.opacity = "0";
    card.style.transform = "translateY(24px)";
    card.style.transition = `all 0.6s ease-out ${index * 0.1}s`;
    observer.observe(card);
  });

  // Observe tech items
  document.querySelectorAll(".tech-item").forEach((item, index) => {
    item.style.opacity = "0";
    item.style.transform = "translateY(24px)";
    item.style.transition = `all 0.6s ease-out ${index * 0.1}s`;
    observer.observe(item);
  });

  // ===================================================================
  // PARALLAX EFFECT ON SCROLL (Subtle)
  // ===================================================================
  const parallaxElements = document.querySelectorAll(".bg-glow");

  const handleParallax = () => {
    const scrolled = window.pageYOffset;

    parallaxElements.forEach((element, index) => {
      const speed = 0.5 + index * 0.2;
      const yPos = -(scrolled * speed);
      element.style.transform = `translateY(${yPos}px)`;
    });
  };

  window.addEventListener("scroll", handleParallax, { passive: true });

  // ===================================================================
  // KEYBOARD NAVIGATION ENHANCEMENT
  // ===================================================================
  document.addEventListener("keydown", (e) => {
    // Tab trap in modal when open
    if (successModal.classList.contains("is-open") && e.key === "Tab") {
      const focusableElements = successModal.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      const firstElement = focusableElements[0];
      const lastElement = focusableElements[focusableElements.length - 1];

      if (e.shiftKey) {
        if (document.activeElement === firstElement) {
          e.preventDefault();
          lastElement.focus();
        }
      } else {
        if (document.activeElement === lastElement) {
          e.preventDefault();
          firstElement.focus();
        }
      }
    }
  });

  // ===================================================================
  // PREVENT FLASH OF UNSTYLED CONTENT
  // ===================================================================
  window.addEventListener("load", () => {
    document.body.style.visibility = "visible";
  });

  // ===================================================================
  // CONSOLE EASTER EGG
  // ===================================================================
  console.log(
    "%c🚀 Mirai Stream",
    "font-size: 24px; font-weight: bold; background: linear-gradient(135deg, #10b981 0%, #34d399 100%); -webkit-background-clip: text; -webkit-text-fill-color: transparent;",
  );
  console.log(
    "%cInterested in joining our team? Reach out!",
    "font-size: 14px; color: #10b981;",
  );
  console.log(
    "%cBuilt with ❤️ using Tauri & Rust",
    "font-size: 12px; color: #71717a;",
  );

  // ===================================================================
  // ANALYTICS PLACEHOLDER
  // ===================================================================
  // Add your analytics tracking here
  // Example: Google Analytics, Plausible, etc.
})();
