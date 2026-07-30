<x-layout>
    <x-slot:title>Sign Up - Scoutline</x-slot:title>
    <x-slot:styles>
        <link rel="stylesheet" href="{{ asset('css/signup.css') }}">
    </x-slot:styles>
    
    <!-- SIGNUP PAGE -->
    <div class="auth-wrapper">
        <div class="auth-card">

            <!-- Signup Header -->
            <div class="auth-header">
                <h2>Create Account</h2>
                <p>Join Scoutline or <a href="/login">sign in to your dashboard</a></p>
            </div>

            <!-- Validation Errors -->
            @if ($errors->any())
                <div class="error-alert">
                    <ul>
                        @foreach ($errors->all() as $error)
                            <li>{{ $error }}</li>
                        @endforeach
                    </ul>
                </div>
            @endif

            <!-- Signup Form -->
            <form action="/signup" method="POST">
                @csrf
                
                <div class="form-group">
                    <label class="form-label">Full Name</label>
                    <input type="text" name="name" class="form-input" 
                           value="{{ old('name') }}" required placeholder="John Doe">
                </div>

                <div class="form-group">
                    <label class="form-label">Email Address</label>
                    <input type="email" name="email" class="form-input" 
                           value="{{ old('email') }}" required placeholder="name@example.com">
                </div>

                <!-- Password Field with Toggle -->
                <div class="form-group">
                    <label class="form-label">Password</label>
                    <div class="input-container">
                        <input type="password" name="password" class="form-input" 
                               required placeholder="••••••••">
                        <button type="button" class="toggle-password-btn" aria-label="Toggle password visibility">
                            <svg class="eye-icon" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor">
                                <path stroke-linecap="round" stroke-linejoin="round" d="M2.036 12.322a1.012 1.012 0 0 1 0-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178Z" />
                                <path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
                            </svg>
                        </button>
                    </div>
                </div>
                
                <!-- Confirm Password Field with Toggle -->
                <div class="form-group">
                    <label class="form-label">Confirm Password</label>
                    <div class="input-container">
                        <input type="password" name="password_confirmation" class="form-input" 
                               required placeholder="••••••••">
                        <button type="button" class="toggle-password-btn" aria-label="Toggle password visibility">
                            <svg class="eye-icon" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor">
                                <path stroke-linecap="round" stroke-linejoin="round" d="M2.036 12.322a1.012 1.012 0 0 1 0-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178Z" />
                                <path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
                            </svg>
                        </button>
                    </div>
                </div>

                <button type="submit" class="btn-primary">Register Account</button>
            </form>

        </div>
    </div>
    
    <!-- Link to external JS -->
    <script src="{{ asset('js/auth.js') }}"></script>
</x-layout>